//! Security-audit proofs of concept (2026-12-01).
//!
//! These tests drive the REAL Anchor entrypoint (`crate::entry`) on the host,
//! so account deserialization, Anchor constraints (seeds, has_one, init) and the
//! unmodified `execute` / `retire_strategy` handlers all run. Only what lives
//! outside this program is emulated, through `SyscallStubs`:
//!   - the Clock and Rent sysvars;
//!   - the System program's `create_account` (checkpoint `init`);
//!   - Kamino `refresh_reserve` / `deposit_reserve_liquidity` /
//!     `redeem_reserve_collateral` at the level of SPL balances and the reserve
//!     fields `kamino::value` reads (1 cToken == 1 micro-USDC in these fixtures);
//!   - Circle `deposit_for_burn_with_hook` (debits the burn account) and
//!     `receive_message` (credits the recipient token account).
//!
//! One host/on-chain difference matters and is stated where it applies: on the
//! host a failing CPI returns `Err` to the caller, while on-chain a failing CPI
//! aborts the whole transaction (agave `cpi_common`:
//! `invoke_context.process_instruction(..)?`). Nothing asserted below depends on
//! a CPI error being recoverable.

use super::*;
use anchor_lang::solana_program::{
    account_info::AccountInfo,
    clock::Clock,
    entrypoint::ProgramResult,
    instruction::Instruction,
    program_error::ProgramError,
    program_option::COption,
    program_pack::Pack,
    program_stubs::{set_syscall_stubs, SyscallStubs},
    rent::Rent,
    system_program,
};
use anchor_lang::{AccountDeserialize, AccountSerialize};
use anchor_spl::token::spl_token;
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, MutexGuard, OnceLock};

const ONE: u64 = 1_000_000;
const ERR_ACCOUNTS: u32 = 6003;
const ERR_AMOUNT: u32 = 6004;
const ERR_LIMIT: u32 = 6005;
const ERR_SLIPPAGE: u32 = 6006;
const ERR_CONSTRAINT_SEEDS: u32 = 2006;
/// Stand-in for any klend refresh failure (ReserveDeprecated, InvalidOracleConfig, ...).
const KAMINO_REFRESH_FAILED: u32 = 6066;

// ---- SYSCALL STUBS (outside world) ----

#[derive(Default)]
struct World {
    slot: u64,
    timestamp: i64,
    /// Reserves whose `refresh_reserve` fails (deprecated reserve, changed oracles, ...).
    dead: HashSet<Pubkey>,
    /// USDC the MessageTransmitter stub credits to the recipient on receive.
    receive_mint: u64,
}

static WORLD: OnceLock<Mutex<World>> = OnceLock::new();
static SERIAL: Mutex<()> = Mutex::new(());

fn world() -> MutexGuard<'static, World> {
    WORLD
        .get_or_init(|| Mutex::new(World::default()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn serial() -> MutexGuard<'static, ()> {
    SERIAL.lock().unwrap_or_else(|e| e.into_inner())
}

struct Stubs;
impl SyscallStubs for Stubs {
    fn sol_log(&self, _message: &str) {}
    fn sol_log_data(&self, _fields: &[&[u8]]) {}
    fn sol_get_clock_sysvar(&self, var_addr: *mut u8) -> u64 {
        let w = world();
        let clock = Clock {
            slot: w.slot,
            epoch_start_timestamp: 0,
            epoch: 0,
            leader_schedule_epoch: 0,
            unix_timestamp: w.timestamp,
        };
        unsafe { *(var_addr as *mut Clock) = clock };
        0
    }
    fn sol_get_rent_sysvar(&self, var_addr: *mut u8) -> u64 {
        unsafe { *(var_addr as *mut Rent) = Rent::default() };
        0
    }
    fn sol_invoke_signed(
        &self,
        ix: &Instruction,
        infos: &[AccountInfo],
        _seeds: &[&[&[u8]]],
    ) -> ProgramResult {
        cpi(ix, infos)
    }
}

fn find<'a, 'b>(infos: &'a [AccountInfo<'b>], key: &Pubkey) -> std::result::Result<&'a AccountInfo<'b>, ProgramError> {
    infos.iter().find(|i| i.key == key).ok_or(ProgramError::NotEnoughAccountKeys)
}

fn token_amount(info: &AccountInfo) -> u64 {
    spl_token::state::Account::unpack(&info.try_borrow_data().unwrap()).unwrap().amount
}

fn set_token_amount(info: &AccountInfo, amount: u64) {
    let mut d = info.try_borrow_mut_data().unwrap();
    let mut a = spl_token::state::Account::unpack(&d).unwrap();
    a.amount = amount;
    spl_token::state::Account::pack(a, &mut d).unwrap();
}

fn bump_reserve(reserve: &AccountInfo, delta: i128) {
    let mut d = reserve.try_borrow_mut_data().unwrap();
    for at in [224usize, 2592] {
        let v = u64::from_le_bytes(d[at..at + 8].try_into().unwrap()) as i128 + delta;
        d[at..at + 8].copy_from_slice(&(v as u64).to_le_bytes());
    }
}

fn cpi(ix: &Instruction, infos: &[AccountInfo]) -> ProgramResult {
    if ix.program_id == system_program::ID {
        // SystemInstruction::CreateAccount { lamports, space, owner }
        let d = &ix.data;
        assert_eq!(u32::from_le_bytes(d[..4].try_into().unwrap()), 0, "only create_account is emulated");
        let lamports = u64::from_le_bytes(d[4..12].try_into().unwrap());
        let space = u64::from_le_bytes(d[12..20].try_into().unwrap()) as usize;
        let owner = Pubkey::new_from_array(d[20..52].try_into().unwrap());
        let from = find(infos, &ix.accounts[0].pubkey)?;
        let to = find(infos, &ix.accounts[1].pubkey)?;
        assert_eq!(to.data_len(), space, "the harness pre-sizes the checkpoint PDA");
        **from.try_borrow_mut_lamports()? -= lamports;
        **to.try_borrow_mut_lamports()? += lamports;
        to.assign(&owner);
        return Ok(());
    }
    if ix.program_id == kamino::PROGRAM {
        let tag: [u8; 8] = ix.data[..8].try_into().unwrap();
        if tag == kamino::REFRESH {
            let reserve = find(infos, &ix.accounts[0].pubkey)?;
            if world().dead.contains(reserve.key) {
                return Err(ProgramError::Custom(KAMINO_REFRESH_FAILED));
            }
            let slot = world().slot;
            let mut d = reserve.try_borrow_mut_data()?;
            d[16..24].copy_from_slice(&slot.to_le_bytes());
            d[24] = 0;
            return Ok(());
        }
        let deposit = tag == kamino::DEPOSIT;
        assert!(deposit || tag == kamino::REDEEM, "unknown Kamino instruction");
        let amount = u64::from_le_bytes(ix.data[8..16].try_into().unwrap());
        let (r, i, c) = if deposit { (1, 7, 8) } else { (2, 8, 7) };
        let reserve = find(infos, &ix.accounts[r].pubkey)?;
        let idle = find(infos, &ix.accounts[i].pubkey)?;
        let collateral = find(infos, &ix.accounts[c].pubkey)?;
        if deposit {
            let have = token_amount(idle);
            if have < amount {
                return Err(ProgramError::InsufficientFunds);
            }
            set_token_amount(idle, have - amount);
            set_token_amount(collateral, token_amount(collateral) + amount);
            bump_reserve(reserve, amount as i128);
        } else {
            let have = token_amount(collateral);
            if have < amount {
                return Err(ProgramError::InsufficientFunds);
            }
            set_token_amount(collateral, have - amount);
            set_token_amount(idle, token_amount(idle) + amount);
            bump_reserve(reserve, -(amount as i128));
        }
        // klend leaves the reserve stale after a lending instruction
        reserve.try_borrow_mut_data()?[24] = 1;
        return Ok(());
    }
    if ix.program_id == CCTP {
        // deposit_for_burn_with_hook: params start with amount (u64 LE); burn account at 3
        let amount = u64::from_le_bytes(ix.data[8..16].try_into().unwrap());
        let idle = find(infos, &ix.accounts[3].pubkey)?;
        let have = token_amount(idle);
        if have < amount {
            return Err(ProgramError::InsufficientFunds);
        }
        set_token_amount(idle, have - amount);
        return Ok(());
    }
    if ix.program_id == TRANSMITTER {
        // receive_message: Circle mints `amount - fee_executed` to the recipient (index 15)
        let minted = world().receive_mint;
        let idle = find(infos, &ix.accounts[15].pubkey)?;
        set_token_amount(idle, token_amount(idle) + minted);
        return Ok(());
    }
    Err(ProgramError::IncorrectProgramId)
}

// ---- FIXTURE ----

type Meta = (Pubkey, bool, bool); // key, signer, writable

fn leak(key: Pubkey, lamports: u64, data: Vec<u8>, owner: Pubkey, executable: bool) -> AccountInfo<'static> {
    AccountInfo::new(
        Box::leak(Box::new(key)),
        false,
        false,
        Box::leak(Box::new(lamports)),
        Box::leak(data.into_boxed_slice()),
        Box::leak(Box::new(owner)),
        executable,
        0,
    )
}

fn token_data(mint: Pubkey, owner: Pubkey, amount: u64) -> Vec<u8> {
    let mut d = vec![0u8; spl_token::state::Account::LEN];
    spl_token::state::Account::pack(
        spl_token::state::Account {
            mint,
            owner,
            amount,
            delegate: COption::None,
            state: spl_token::state::AccountState::Initialized,
            is_native: COption::None,
            delegated_amount: 0,
            close_authority: COption::None,
        },
        &mut d,
    )
    .unwrap();
    d
}

/// Reserve at the pinned klend layout, no borrows/fees: exchange rate 1:1.
fn reserve_data(s: &Strategy, liquidity: u64) -> Vec<u8> {
    let mut d = vec![0u8; 2600];
    d[..8].copy_from_slice(&[43, 242, 204, 202, 26, 247, 59, 127]);
    d[8..16].copy_from_slice(&1u64.to_le_bytes());
    d[24] = 1; // stale until refreshed in the slot
    d[32..64].copy_from_slice(s.market.as_ref());
    d[128..160].copy_from_slice(USDC.as_ref());
    d[160..192].copy_from_slice(s.liquidity_supply.as_ref());
    d[224..232].copy_from_slice(&liquidity.to_le_bytes());
    d[272..280].copy_from_slice(&6u64.to_le_bytes());
    d[2560..2592].copy_from_slice(s.collateral_mint.as_ref());
    d[2592..2600].copy_from_slice(&liquidity.to_le_bytes());
    d
}

fn evm(n: u8) -> [u8; 32] {
    let mut b = [0; 32];
    b[12..].fill(n);
    b
}

struct Fx {
    agent: Pubkey,
    idle: Pubkey,
    executor: Pubkey,
    governance: Pubkey,
    strategies: Vec<Strategy>,
    burn: Vec<Meta>,
    receive: Vec<Meta>,
    accounts: HashMap<Pubkey, AccountInfo<'static>>,
}

impl Fx {
    /// `collateral[i]` is strategy i's cToken balance (== its USDC value here).
    fn new(collateral: &[u64], idle_usdc: u64) -> Fx {
        set_syscall_stubs(Box::new(Stubs));
        {
            let mut w = world();
            *w = World::default();
            w.slot = 1_000;
            w.timestamp = 1_800_000_000;
        }
        let seed = [7u8; 32];
        let (agent, bump) = Pubkey::find_program_address(&[b"agent", &seed], &crate::ID);
        let idle = Pubkey::find_program_address(&[b"idle", agent.as_ref()], &crate::ID).0;
        let executor = Pubkey::new_unique();
        let governance = Pubkey::new_unique();
        let guardian = Pubkey::new_unique();
        let token = anchor_spl::token::ID;
        let mut accounts = HashMap::new();
        let mut put = |info: AccountInfo<'static>| {
            accounts.insert(*info.key, info);
        };

        let strategies: Vec<Strategy> = collateral
            .iter()
            .map(|_| Strategy {
                protocol: 1,
                reserve: Pubkey::new_unique(),
                market: Pubkey::new_unique(),
                market_authority: Pubkey::new_unique(),
                liquidity_supply: Pubkey::new_unique(),
                collateral_mint: Pubkey::new_unique(),
                collateral: Pubkey::new_unique(),
                oracles: [Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique(), kamino::PROGRAM],
                cap: 1_000_000 * ONE,
                retired: false,
            })
            .collect();
        for (s, units) in strategies.iter().zip(collateral) {
            // other lenders hold 1M USDC in the same reserve
            put(leak(s.reserve, 1, reserve_data(s, 1_000_000 * ONE + units), kamino::PROGRAM, false));
            put(leak(s.collateral, 1, token_data(s.collateral_mint, agent, *units), token, false));
            for k in [s.market, s.market_authority, s.liquidity_supply, s.collateral_mint, s.oracles[0], s.oracles[1], s.oracles[2]] {
                put(leak(k, 1, vec![], kamino::PROGRAM, false));
            }
        }
        let a = Agent {
            seed,
            bump,
            governance,
            executor,
            guardian,
            idle,
            paused: false,
            sequence: 0,
            route: Route {
                chain_id: 8453,
                domain: 6,
                agent: evm(1),
                adapter: evm(2),
                mint: evm(3),
                token_messenger: evm(4),
                max_per_transfer: 1_000_000 * ONE,
                capacity: 1_000_000 * ONE,
                refill_per_second: 0,
                max_fee_bps: 10,
            },
            level: 1_000_000 * ONE,
            updated_at: 1_800_000_000,
            strategies: strategies.clone(),
        };
        let mut agent_data = Vec::new();
        a.try_serialize(&mut agent_data).unwrap();
        agent_data.resize(4096, 0);
        put(leak(agent, 1, agent_data, crate::ID, false));
        put(leak(idle, 1, token_data(USDC, agent, idle_usdc), token, false));
        for k in [executor, governance, guardian] {
            put(leak(k, 1_000 * 1_000_000_000, vec![], system_program::ID, false));
        }
        for (k, exe) in [
            (system_program::ID, true),
            (kamino::PROGRAM, true),
            (CCTP, true),
            (TRANSMITTER, true),
            (token, true),
            (USDC, false),
            (anchor_lang::solana_program::sysvar::instructions::ID, false),
        ] {
            put(leak(k, 1, vec![], Pubkey::new_unique(), exe));
        }
        // CCTP accounts the agent does not pin (Circle authenticates them itself)
        let k = |accounts: &mut HashMap<Pubkey, AccountInfo<'static>>| {
            let key = Pubkey::new_unique();
            accounts.insert(key, leak(key, 1, vec![], Pubkey::new_unique(), false));
            key
        };
        let (sa, deny, mtst, tmst, rtm, minter, local, event, tmea) = (
            k(&mut accounts), k(&mut accounts), k(&mut accounts), k(&mut accounts), k(&mut accounts),
            k(&mut accounts), k(&mut accounts), k(&mut accounts), k(&mut accounts),
        );
        let burn = vec![
            (agent, false, false),
            (executor, true, true),
            (sa, false, false),
            (idle, false, true),
            (deny, false, false),
            (mtst, false, true),
            (tmst, false, false),
            (rtm, false, false),
            (minter, false, false),
            (local, false, true),
            (USDC, false, true),
            (event, true, true),
            (TRANSMITTER, false, false),
            (CCTP, false, false),
            (token, false, false),
            (system_program::ID, false, false),
            (tmea, false, false),
            (CCTP, false, false),
            (CCTP, false, false),
        ];
        let (mta, nonce, mtea, pair, fee, custody) = (
            k(&mut accounts), k(&mut accounts), k(&mut accounts), k(&mut accounts), k(&mut accounts), k(&mut accounts),
        );
        let receive = vec![
            (Pubkey::default(), true, true), // payer, filled per call
            (agent, false, false),
            (mta, false, false),
            (mtst, false, false),
            (nonce, false, true),
            (CCTP, false, false),
            (system_program::ID, false, false),
            (mtea, false, false),
            (TRANSMITTER, false, false),
            (tmst, false, false),
            (rtm, false, false),
            (minter, false, true),
            (local, false, true),
            (pair, false, false),
            (fee, false, true),
            (idle, false, true),
            (custody, false, true),
            (token, false, false),
            (tmea, false, false),
            (CCTP, false, false),
            (TRANSMITTER, false, false),
        ];
        Fx { agent, idle, executor, governance, strategies, burn, receive, accounts }
    }

    fn state(&self) -> Agent {
        let info = &self.accounts[&self.agent];
        let data = info.try_borrow_data().unwrap();
        Agent::try_deserialize(&mut &data[..]).unwrap()
    }

    fn idle_balance(&self) -> u64 {
        token_amount(&self.accounts[&self.idle])
    }

    fn collateral(&self, i: usize) -> u64 {
        token_amount(&self.accounts[&self.strategies[i].collateral])
    }

    /// The account list `ops/src/solana/instructions.ts::executeInstruction`
    /// builds: fixed accounts, the action prefix, seven observation accounts per
    /// LIVE strategy, then the Kamino program.
    fn execute_metas(&mut self, payer: Pubkey, prefix: &[Meta]) -> Vec<Meta> {
        let a = self.state();
        let checkpoint = self.checkpoint_account(a.sequence, a.strategies.len());
        if !self.accounts.contains_key(&payer) {
            self.accounts.insert(payer, leak(payer, 1_000 * 1_000_000_000, vec![], system_program::ID, false));
        }
        let mut v = vec![
            (self.agent, false, true),
            (self.idle, false, true),
            (payer, true, true),
            (checkpoint, false, true),
            (system_program::ID, false, false),
        ];
        v.extend_from_slice(prefix);
        for s in a.strategies.iter().filter(|s| !s.retired) {
            v.extend(observation_block(s));
        }
        v.push((kamino::PROGRAM, false, false));
        v
    }

    fn checkpoint_account(&mut self, sequence: u64, strategies: usize) -> Pubkey {
        let key = Pubkey::find_program_address(&[b"checkpoint", self.agent.as_ref(), &sequence.to_le_bytes()], &crate::ID).0;
        self.accounts
            .entry(key)
            .or_insert_with(|| leak(key, 0, vec![0u8; 133 + 49 * strategies], system_program::ID, false));
        key
    }

    fn run(&self, metas: &[Meta], data: Vec<u8>) -> ProgramResult {
        let infos: Vec<AccountInfo<'static>> = metas
            .iter()
            .map(|(k, signer, writable)| {
                let mut ai = self.accounts.get(k).unwrap_or_else(|| panic!("unknown account {k}")).clone();
                ai.is_signer = *signer;
                ai.is_writable = *writable;
                ai
            })
            .collect();
        let infos: &'static [AccountInfo<'static>] = Box::leak(infos.into_boxed_slice());
        // A failed transaction is atomic on-chain: snapshot every account and
        // roll back on error, so a rejected attempt leaves no trace.
        let snapshot: Vec<(Pubkey, u64, Vec<u8>, Pubkey)> = self
            .accounts
            .values()
            .map(|a| (*a.key, a.lamports(), a.try_borrow_data().unwrap().to_vec(), *a.owner))
            .collect();
        let result = crate::entry(&crate::ID, infos, &data);
        if result.is_err() {
            for (key, lamports, data, owner) in snapshot {
                let a = &self.accounts[&key];
                **a.try_borrow_mut_lamports().unwrap() = lamports;
                a.try_borrow_mut_data().unwrap().copy_from_slice(&data);
                a.assign(&owner);
            }
        }
        result
    }

    fn execute(&mut self, payer: Pubkey, prefix: &[Meta], action: Action) -> ProgramResult {
        let metas = self.execute_metas(payer, prefix);
        self.run(&metas, execute_data(&action))
    }

    fn last_checkpoint(&self) -> Checkpoint {
        let seq = self.state().sequence - 1;
        let key = Pubkey::find_program_address(&[b"checkpoint", self.agent.as_ref(), &seq.to_le_bytes()], &crate::ID).0;
        let data = self.accounts[&key].try_borrow_data().unwrap();
        Checkpoint::try_deserialize(&mut &data[..]).unwrap()
    }

    /// `kaminoAdapter.executionAccounts(agent, idle, strategy, deposit)`.
    fn kamino_prefix(&self, s: &Strategy, deposit: bool) -> Vec<Meta> {
        let token = anchor_spl::token::ID;
        let ix_sysvar = anchor_lang::solana_program::sysvar::instructions::ID;
        let keys = if deposit {
            [self.agent, s.reserve, s.market, s.market_authority, USDC, s.liquidity_supply, s.collateral_mint, self.idle, s.collateral, token, token, ix_sysvar]
        } else {
            [self.agent, s.market, s.reserve, s.market_authority, USDC, s.collateral_mint, s.liquidity_supply, s.collateral, self.idle, token, token, ix_sysvar]
        };
        let writable: &[usize] = if deposit { &[1, 5, 6, 7, 8] } else { &[2, 5, 6, 7, 8] };
        let mut v: Vec<Meta> = keys.iter().enumerate().map(|(i, k)| (*k, false, writable.contains(&i))).collect();
        v.push((kamino::PROGRAM, false, false));
        v
    }

    fn retire(&self, index: u8) -> ProgramResult {
        let s = &self.strategies[index as usize];
        let mut data = discriminator("global:retire_strategy").to_vec();
        data.push(index);
        self.run(&[(self.agent, false, true), (s.collateral, false, false), (self.governance, true, false)], data)
    }

    fn receive_prefix(&self, payer: Pubkey) -> Vec<Meta> {
        let mut v = self.receive.clone();
        v[0] = (payer, true, true);
        v
    }

    /// A message that passes `validate_message` for this agent.
    fn message(&self, amount: u64) -> Vec<u8> {
        let a = self.state();
        let mut b = vec![0; 440];
        for (at, n) in [(0, 1u32), (4, 6), (8, 5), (144, 2000), (148, 1)] {
            b[at..at + 4].copy_from_slice(&n.to_be_bytes());
        }
        for (at, w) in [
            (44, a.route.token_messenger),
            (76, CCTP.to_bytes()),
            (108, self.agent.to_bytes()),
            (152, a.route.mint),
            (184, self.idle.to_bytes()),
            (248, a.route.adapter),
            (376, [9; 32]),
            (408, a.route.agent),
        ] {
            b[at..at + 32].copy_from_slice(&w);
        }
        b[240..248].copy_from_slice(&amount.to_be_bytes());
        b
    }
}

fn observation_block(s: &Strategy) -> [Meta; 7] {
    [
        (s.reserve, false, true),
        (s.market, false, false),
        (s.collateral, false, false),
        (s.oracles[0], false, false),
        (s.oracles[1], false, false),
        (s.oracles[2], false, false),
        (s.oracles[3], false, false),
    ]
}

fn execute_data(action: &Action) -> Vec<u8> {
    let mut data = discriminator("global:execute").to_vec();
    action.serialize(&mut data).unwrap();
    data
}

fn custom(r: ProgramResult) -> u32 {
    match r {
        Err(ProgramError::Custom(code)) => code,
        other => panic!("expected a custom program error, got {other:?}"),
    }
}

// ---- TESTS ----

/// Harness self-check: the honest paths succeed and move what they claim.
#[test]
fn audit_harness_honest_allocate_deallocate_bridge_and_observe() {
    let _g = serial();
    let mut fx = Fx::new(&[0, 0], 100 * ONE);
    let executor = fx.executor;
    let p0 = fx.kamino_prefix(&fx.strategies[0].clone(), true);
    fx.execute(executor, &p0, Action::Allocate { index: 0, amount: 40 * ONE, minimum: 40 * ONE }).unwrap();
    assert_eq!(fx.idle_balance(), 60 * ONE);
    assert_eq!(fx.collateral(0), 40 * ONE);
    let cp = fx.last_checkpoint();
    assert_eq!(cp.positions[0].value, 40 * ONE);
    assert!(!cp.positions[0].observation_failed);

    let r0 = fx.kamino_prefix(&fx.strategies[0].clone(), false);
    fx.execute(executor, &r0, Action::Deallocate { index: 0, amount: 15 * ONE, minimum: 15 * ONE }).unwrap();
    assert_eq!(fx.idle_balance(), 75 * ONE);

    let burn = fx.burn.clone();
    fx.execute(executor, &burn, Action::BridgeOut { amount: 75 * ONE, min_receive: 75 * ONE }).unwrap();
    assert_eq!(fx.idle_balance(), 0);
    assert_eq!(fx.last_checkpoint().movement.kind, 1);
    assert_eq!(fx.state().sequence, 3);
}

/// SOL-1 FIXED — on the audited commit `ebe0cac`, retiring strategy 0 made every
/// higher-index strategy impossible to deallocate or allocate (`Accounts`, 6003):
/// the refresh block was read at `13 + index*7` while the observation tail only
/// carries live strategies. The block is now located by live position.
#[test]
fn audit_s1_fixed_retiring_a_lower_index_strategy_keeps_higher_strategies_operable() {
    let _g = serial();
    let mut fx = Fx::new(&[0, 50 * ONE], 0);
    fx.retire(0).unwrap();
    assert!(fx.state().strategies[0].retired);

    let executor = fx.executor;
    let s1 = fx.strategies[1].clone();
    // exactly the account list the ops client builds (live tail only)
    let r1 = fx.kamino_prefix(&s1, false);
    fx.execute(executor, &r1, Action::Deallocate { index: 1, amount: 10 * ONE, minimum: 10 * ONE }).unwrap();
    assert_eq!(fx.idle_balance(), 10 * ONE, "the higher-index strategy exits again");
    assert_eq!(fx.collateral(1), 40 * ONE);

    let d1 = fx.kamino_prefix(&s1, true);
    fx.execute(executor, &d1, Action::Allocate { index: 1, amount: 5 * ONE, minimum: 5 * ONE }).unwrap();
    assert_eq!(fx.idle_balance(), 5 * ONE, "and accepts allocations");

    // a retired strategy itself has no live block: it is refused, not misread
    let r0 = fx.kamino_prefix(&fx.strategies[0].clone(), false);
    let err = fx.execute(executor, &r0, Action::Deallocate { index: 0, amount: ONE, minimum: ONE });
    assert!(err.is_err(), "no exit through a retired (empty) strategy");

    // the old padded layout (block read at 13 + index*7) is rejected
    let mut padded = r1.clone();
    padded.extend(observation_block(&s1));
    let err = fx.execute(executor, &padded, Action::Deallocate { index: 1, amount: ONE, minimum: ONE });
    assert_eq!(custom(err), ERR_ACCOUNTS);
}

/// S2 — one active reserve whose refresh fails while it still holds collateral
/// blocks BridgeOut of IDLE USDC, blocks its own exit, and cannot be retired.
/// (On-chain the refresh CPI failure aborts the transaction outright; on the
/// host the stub returns Err — both end in the same rejected instruction.)
#[test]
fn audit_s2_dead_reserve_with_collateral_freezes_idle_and_its_own_exit() {
    let _g = serial();
    let mut fx = Fx::new(&[10 * ONE, 0], 100 * ONE);
    let executor = fx.executor;
    let burn = fx.burn.clone();
    world().dead.insert(fx.strategies[0].reserve);

    // 100 idle USDC that never touch Kamino cannot be sent home
    let err = fx.execute(executor, &burn, Action::BridgeOut { amount: 100 * ONE, min_receive: 100 * ONE });
    assert_eq!(custom(err), KAMINO_REFRESH_FAILED);
    // the dead reserve's own exit needs the same refresh
    let r0 = fx.kamino_prefix(&fx.strategies[0].clone(), false);
    let err = fx.execute(executor, &r0, Action::Deallocate { index: 0, amount: 10 * ONE, minimum: 10 * ONE });
    assert_eq!(custom(err), KAMINO_REFRESH_FAILED);
    // and it cannot be retired while it holds collateral
    assert_eq!(custom(fx.retire(0)), ERR_AMOUNT);
    // allocation into the healthy strategy is blocked too
    let d1 = fx.kamino_prefix(&fx.strategies[1].clone(), true);
    let err = fx.execute(executor, &d1, Action::Allocate { index: 1, amount: ONE, minimum: ONE });
    assert_eq!(custom(err), KAMINO_REFRESH_FAILED);
    assert_eq!(fx.idle_balance(), 100 * ONE);

    // control: once the reserve refreshes again the same send goes through
    world().dead.clear();
    fx.execute(executor, &burn, Action::BridgeOut { amount: 100 * ONE, min_receive: 100 * ONE }).unwrap();
    assert_eq!(fx.idle_balance(), 0);
}

/// SOL-2 FIXED — on `ebe0cac` any account could append a checkpoint whose
/// position is flagged `observation_failed` (value 0) for a healthy reserve by
/// passing the reserve read-only or a wrong oracle/market key: `refresh_value`
/// returned `Err(Accounts)` before the CPI and `settle_observation` tolerated it
/// for Observe/Receive, so NAV (which fails closed on the flag) stalled. The block
/// binding is now a hard error and no checkpoint is written.
#[test]
fn audit_sol2_fixed_misbound_observation_is_rejected_not_tolerated() {
    let _g = serial();
    let mut fx = Fx::new(&[25 * ONE], 0);
    let attacker = Pubkey::new_unique();

    fx.execute(fx.executor, &[], Action::Observe).unwrap();
    let honest = fx.last_checkpoint();
    assert_eq!((honest.positions[0].value, honest.positions[0].observation_failed), (25 * ONE, false));
    let sequence = fx.state().sequence;

    // (a) reserve passed read-only by a stranger
    let mut metas = fx.execute_metas(attacker, &[]);
    let at = metas.iter().position(|m| m.0 == fx.strategies[0].reserve).unwrap();
    metas[at].2 = false;
    assert_eq!(custom(fx.run(&metas, execute_data(&Action::Observe))), ERR_ACCOUNTS);

    // (b) a wrong oracle key
    let mut metas = fx.execute_metas(attacker, &[]);
    let oracle = fx.strategies[0].oracles[0];
    let at = metas.iter().position(|m| m.0 == oracle).unwrap();
    metas[at].0 = fx.executor;
    assert_eq!(custom(fx.run(&metas, execute_data(&Action::Observe))), ERR_ACCOUNTS);

    // nothing was stamped: the newest checkpoint is still the honest one
    assert_eq!(fx.state().sequence, sequence, "no poisoned checkpoint was written");
    let cp = fx.last_checkpoint();
    assert!(!cp.positions[0].observation_failed);
    assert_eq!(cp.positions[0].value, 25 * ONE);
}

/// S3 — a free, permissionless Observe moves the sequence that seeds the next
/// checkpoint PDA, so any pending executor/relayer transaction built for the
/// previous sequence fails with ConstraintSeeds.
#[test]
fn audit_s3_permissionless_observe_invalidates_pending_executor_transactions() {
    let _g = serial();
    let mut fx = Fx::new(&[0], 100 * ONE);
    let executor = fx.executor;
    let burn = fx.burn.clone();
    // the executor signs a BridgeOut against sequence 0
    let pending = fx.execute_metas(executor, &burn);
    // a stranger front-runs it with an Observe at the same sequence
    let attacker = Pubkey::new_unique();
    fx.execute(attacker, &[], Action::Observe).unwrap();
    assert_eq!(fx.state().sequence, 1);
    // the executor's transaction now names the wrong checkpoint PDA
    let err = fx.run(&pending, execute_data(&Action::BridgeOut { amount: 100 * ONE, min_receive: 100 * ONE }));
    assert_eq!(custom(err), ERR_CONSTRAINT_SEEDS);
    assert_eq!(fx.idle_balance(), 100 * ONE);
    // the griefing cost is one rent-exempt checkpoint per invalidated transaction
    let rent = Rent::default().minimum_balance(133 + 49);
    assert!(rent < 3_000_000, "about 0.002 SOL per griefed transaction, got {rent}");
}

/// SOL-6 FIXED — on `ebe0cac` allocation into any strategy was refused (`Limit`)
/// while ANY other strategy's value sat above its own cap, e.g. after interest.
/// The cap now binds the strategy being allocated to only.
#[test]
fn audit_sol6_fixed_cap_binds_only_the_allocated_strategy() {
    let _g = serial();
    let mut fx = Fx::new(&[11 * ONE, 0], 50 * ONE);
    // strategy 0 reached its cap and earned interest above it
    let mut a = fx.state();
    a.strategies[0].cap = 10 * ONE;
    {
        let info = &fx.accounts[&fx.agent];
        let mut d = info.try_borrow_mut_data().unwrap();
        let mut w: &mut [u8] = &mut d;
        a.try_serialize(&mut w).unwrap();
    }
    let executor = fx.executor;
    let d1 = fx.kamino_prefix(&fx.strategies[1].clone(), true);
    fx.execute(executor, &d1, Action::Allocate { index: 1, amount: 10 * ONE, minimum: 10 * ONE }).unwrap();
    assert_eq!(fx.collateral(1), 10 * ONE, "strategy 1 accepts its allocation");
    // allocating more into the strategy that is over its own cap is still refused
    let d0 = fx.kamino_prefix(&fx.strategies[0].clone(), true);
    let err = fx.execute(executor, &d0, Action::Allocate { index: 0, amount: ONE, minimum: ONE });
    assert_eq!(custom(err), ERR_LIMIT);
}

/// A Base->Solana delivery that Circle attested with a fee above the SOLANA
/// route's immutable `max_fee_bps` can never be received: only the agent PDA is
/// the destination caller, and every attempt fails `receive_bound`. Nothing ties
/// the Base route's Timelock-configurable `maxFeeBps` to the Solana value.
#[test]
fn audit_receive_with_fee_above_solana_route_cap_is_permanently_undeliverable() {
    let _g = serial();
    let mut fx = Fx::new(&[0], 0);
    let relayer = Pubkey::new_unique();
    let message = fx.message(10_000 * ONE);
    // Base route allowed 20 bps; Circle executed 15 bps (<= the burn's maxFee)
    world().receive_mint = 10_000 * ONE - 15 * ONE;
    let prefix = fx.receive_prefix(relayer);
    let err = fx.execute(relayer, &prefix, Action::Receive { message: message.clone(), attestation: vec![1] });
    assert_eq!(custom(err), ERR_SLIPPAGE, "Solana route max_fee_bps is 10");
    assert_eq!(fx.idle_balance(), 0);
    // control: within 10 bps it lands
    world().receive_mint = 10_000 * ONE - 10 * ONE;
    fx.execute(relayer, &prefix, Action::Receive { message, attestation: vec![1] }).unwrap();
    assert_eq!(fx.idle_balance(), 9_990 * ONE);
}
