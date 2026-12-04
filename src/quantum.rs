//! Whether each masternode's collateral key is quantum safe: its public key has never been on chain,
//! so the chain shows only its hash.
//!
//! A collateral's public key goes on chain when:
//! - `registration`: a ProRegTx names a collateral output that already existed. Dash Core then requires
//!   the collateral key's signature on the payload, a compact signature the public key can be recovered
//!   from. A ProRegTx that creates its own collateral output carries none. Any such registration exposes
//!   every collateral at that address.
//! - `spent`: the address has spent an output, whose input shows the public key (or a P2SH redeem
//!   script with its keys). Our dashd is pruned and has no address index, so Hyphen answers this; it is
//!   asked only about addresses nothing else has exposed.
//! - `p2pk`: the collateral output pays a bare public key.
//! - `key_reuse`: the key is also another masternode's owner or voting key (now, or before a change
//!   `mn_changes` recorded), which signs ProUpRegTxes on Core and withdrawals and votes on Platform. Consensus only keeps a masternode's own keys apart from
//!   its collateral (`bad-protx-collateral-reuse`). Counted without looking for such a signature.
//!
//! A shared collateral (`keyless`) is held by no key of its own. Off-chain disclosure doesn't count. Not
//! seen: the same key under its other encoding, or inside some other script.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use rand::seq::SliceRandom;
use rusqlite::{Connection, params};
use serde_json::{Value, json};

use crate::db::{self, query_all};
use crate::state::NetCtx;

const ROUND: Duration = Duration::from_secs(600);
/// How long a "never spent" answer stands before the address is asked about again.
const RECHECK: i64 = 6 * 3600;
/// Past this, a "never spent" answer no longer counts: the address is unknown until Hyphen answers again.
const STALE: i64 = 2 * RECHECK;
const PER_ROUND: usize = 200;
const RPC_CHUNK: usize = 200;
/// The pause before each Hyphen request.
const PACE: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Exposure {
    Registration,
    Spent,
    P2pk,
    KeyReuse,
}

const EXPOSURES: [Exposure; 4] = [Exposure::Registration, Exposure::Spent, Exposure::P2pk, Exposure::KeyReuse];

impl Exposure {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Exposure::Registration => "registration",
            Exposure::Spent => "spent",
            Exposure::P2pk => "p2pk",
            Exposure::KeyReuse => "key_reuse",
        }
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Collateral {
    pub(crate) protx: String,
    pub(crate) evo: bool,
    /// `txid-index`.
    outpoint: Option<String>,
    pub(crate) address: Option<String>,
    /// gettxout's `scriptPubKey.type`.
    script_type: Option<String>,
    registered: Option<i64>,
    /// Owner and voting addresses (several, comma-separated, for a shared masternode).
    keys: Vec<String>,
    pub(crate) removed: bool,
}

impl Collateral {
    /// Whether the ProRegTx names an output that already existed (and so carries the collateral key's
    /// signature). A collateral created by the ProRegTx itself has the ProTx hash as its txid.
    fn external(&self) -> Option<bool> {
        let (txid, _) = self.outpoint.as_deref()?.rsplit_once('-')?;
        Some(!txid.eq_ignore_ascii_case(&self.protx))
    }

    /// The output is known, and no single key holds it (a shared collateral's script).
    fn keyless(&self) -> bool {
        self.address.is_none() && self.script_type.as_deref().is_some_and(|t| t != "pubkey")
    }
}

/// Hyphen's answer about an address.
#[derive(Clone, Copy, Debug)]
struct Answer {
    spent: bool,
    /// Hyphen's height when it answered.
    height: Option<i64>,
    checked: i64,
}

impl Answer {
    /// "Spent" always holds; "never spent" only from an index that had reached the registration.
    fn usable(&self, registered: Option<i64>) -> bool {
        self.spent || matches!((self.height, registered), (Some(h), Some(reg)) if h >= reg)
    }
}

/// What the verdicts are worked out from.
pub(crate) struct Loaded {
    pub(crate) rows: Vec<Collateral>,
    answers: HashMap<String, Answer>,
    /// Owner and voting addresses masternodes have since replaced (`mn_changes`).
    pub(crate) past_keys: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Verdict {
    exposed_by: Vec<Exposure>,
    /// `None` until we know the address and Hyphen has lately answered whether it ever spent.
    safe: Option<bool>,
    keyless: bool,
}

impl Verdict {
    pub fn json(&self) -> Value {
        let mut v =
            json!({"safe": self.safe, "exposed_by": self.exposed_by.iter().map(|e| e.name()).collect::<Vec<_>>()});
        if self.keyless {
            v["keyless"] = json!(true);
        }
        v
    }
}

/// Addresses whose key some registration signed with, and those that are some masternode's owner or voting key.
pub(crate) struct Seen<'a> {
    pub(crate) signed: HashSet<&'a str>,
    pub(crate) roles: HashSet<&'a str>,
}

impl<'a> Seen<'a> {
    pub(crate) fn of(rows: &'a [Collateral], past_keys: &'a [String]) -> Self {
        Seen {
            signed: rows.iter().filter(|r| r.external() == Some(true)).filter_map(|r| r.address.as_deref()).collect(),
            roles: rows
                .iter()
                .flat_map(|r| r.keys.iter().map(String::as_str))
                .chain(past_keys.iter().map(String::as_str))
                .collect(),
        }
    }
}

/// Verdicts for the registered masternodes in `rows`. `answers`: what Hyphen lately said about each address.
fn assess(l: &Loaded) -> HashMap<String, Verdict> {
    let (rows, answers) = (&l.rows, &l.answers);
    let seen = Seen::of(rows, &l.past_keys);
    rows.iter()
        .filter(|r| !r.removed)
        .map(|r| {
            let addr = r.address.as_deref();
            // An index that hadn't reached the registration yet knows nothing about this collateral.
            let answer = addr.and_then(|a| answers.get(a)).filter(|a| a.usable(r.registered));
            let mut exposed_by = Vec::new();
            if r.external() == Some(true) || addr.is_some_and(|a| seen.signed.contains(a)) {
                exposed_by.push(Exposure::Registration);
            }
            if answer.is_some_and(|a| a.spent) {
                exposed_by.push(Exposure::Spent);
            }
            if r.script_type.as_deref() == Some("pubkey") {
                exposed_by.push(Exposure::P2pk);
            }
            if addr.is_some_and(|a| seen.roles.contains(a)) {
                exposed_by.push(Exposure::KeyReuse);
            }
            let keyless = exposed_by.is_empty() && r.keyless();
            let safe = if !exposed_by.is_empty() {
                Some(false)
            } else if answer.is_some() && !keyless {
                Some(true)
            } else {
                None
            };
            (r.protx.clone(), Verdict { exposed_by, safe, keyless })
        })
        .collect()
}

/// Addresses whose answer only Hyphen can give: nothing on chain we can see exposes them.
fn to_check(l: &Loaded) -> HashSet<&str> {
    let rows = &l.rows;
    let seen = Seen::of(rows, &l.past_keys);
    rows.iter()
        .filter(|r| !r.removed && r.external() == Some(false))
        .filter_map(|r| r.address.as_deref())
        .filter(|a| !seen.signed.contains(a) && !seen.roles.contains(a))
        .collect()
}

fn load_where(c: &Connection, filter: &str, params: impl rusqlite::Params) -> rusqlite::Result<Loaded> {
    let rows = query_all(
        c,
        &format!(
            "SELECT protx, type, collateral, collateral_address, collateral_type, registered_height, owner_address,
                voting_address, removed IS NOT NULL
             FROM masternodes WHERE {filter}"
        ),
        params,
        |r| {
            let keys = [r.get::<_, Option<String>>(6)?, r.get(7)?]
                .into_iter()
                .flatten()
                .flat_map(|s| s.split(',').map(str::to_owned).collect::<Vec<_>>())
                .filter(|s| !s.is_empty())
                .collect();
            Ok(Collateral {
                protx: r.get(0)?,
                evo: r.get::<_, String>(1)? == "Evo",
                outpoint: r.get(2)?,
                address: r.get(3)?,
                script_type: r.get(4)?,
                registered: r.get(5)?,
                keys,
                removed: r.get(8)?,
            })
        },
    )?;
    let answers = query_all(
        c,
        "SELECT address, spent, height, checked FROM collateral_keys WHERE spent = 1 OR checked >= ?1",
        [db::now() - STALE],
        |r| Ok((r.get(0)?, Answer { spent: r.get(1)?, height: r.get(2)?, checked: r.get(3)? })),
    )?;
    let past: Vec<String> = query_all(
        c,
        "SELECT DISTINCT old FROM mn_changes WHERE field IN ('owner_address', 'voting_address') AND old IS NOT NULL",
        [],
        |r| r.get(0),
    )?;
    let past_keys = past.iter().flat_map(|s| s.split(',')).filter(|s| !s.is_empty()).map(str::to_owned).collect();
    Ok(Loaded { rows, answers, past_keys })
}

pub(crate) fn load(c: &Connection) -> rusqlite::Result<Loaded> {
    load_where(c, "1", [])
}

/// One masternode's verdict, from it and the others whose collateral or keys share its address.
pub fn verdict(c: &Connection, protx: &str) -> rusqlite::Result<Option<Verdict>> {
    let loaded = load_where(
        c,
        "protx = ?1 OR ?2 IN (collateral_address, owner_address, voting_address)
            OR instr(',' || owner_address || ',', ',' || ?2 || ',') > 0",
        params![protx, address_of(c, protx)?],
    )?;
    Ok(assess(&loaded).remove(protx))
}

fn address_of(c: &Connection, protx: &str) -> rusqlite::Result<Option<String>> {
    c.query_row("SELECT collateral_address FROM masternodes WHERE protx = ?1", [protx], |r| r.get(0))
        .or_else(|e| if e == rusqlite::Error::QueryReturnedNoRows { Ok(None) } else { Err(e) })
}

/// Every registered masternode's verdict, by ProTx hash.
pub fn verdicts(c: &Connection) -> rusqlite::Result<HashMap<String, Verdict>> {
    Ok(assess(&load(c)?))
}

#[derive(Clone, Copy, Default)]
struct Bucket {
    masternodes: i64,
    dash: i64,
}

#[derive(Default)]
struct Tally {
    safe: Bucket,
    exposed: Bucket,
    unknown: Bucket,
    keyless: Bucket,
}

impl Tally {
    fn add(&mut self, v: &Verdict, dash: i64) {
        let b = match v.safe {
            Some(true) => &mut self.safe,
            Some(false) => &mut self.exposed,
            None if v.keyless => &mut self.keyless,
            None => &mut self.unknown,
        };
        b.masternodes += 1;
        b.dash += dash;
    }

    fn json(&self) -> Value {
        let all = [self.safe, self.exposed, self.unknown, self.keyless];
        json!({
            "masternodes": all.iter().map(|b| b.masternodes).sum::<i64>(),
            "safe": self.safe.masternodes, "exposed": self.exposed.masternodes,
            "unknown": self.unknown.masternodes, "keyless": self.keyless.masternodes,
            "collateral": {
                "safe": self.safe.dash, "exposed": self.exposed.dash,
                "unknown": self.unknown.dash, "keyless": self.keyless.dash,
            },
        })
    }
}

/// Network totals: registered masternodes and their collateral (in DASH) by verdict, overall and per
/// type, how many each kind of exposure reaches, and how old the oldest "never spent" answer in use is.
pub fn summary(c: &Connection) -> rusqlite::Result<Value> {
    let loaded = load(c)?;
    let verdicts = assess(&loaded);
    let rows = &loaded.rows;
    let (mut all, mut regular, mut evo) = (Tally::default(), Tally::default(), Tally::default());
    let mut by = [0i64; EXPOSURES.len()];
    for r in rows.iter().filter(|r| !r.removed) {
        let Some(v) = verdicts.get(&r.protx) else { continue };
        let dash = if r.evo { 4_000 } else { 1_000 };
        all.add(v, dash);
        if r.evo { &mut evo } else { &mut regular }.add(v, dash);
        for (i, e) in EXPOSURES.iter().enumerate() {
            by[i] += i64::from(v.exposed_by.contains(e));
        }
    }
    // How old the oldest "never spent" answer behind a safe verdict is.
    let checked = rows
        .iter()
        .filter(|r| verdicts.get(&r.protx).is_some_and(|v| v.safe == Some(true)))
        .filter_map(|r| loaded.answers.get(r.address.as_deref()?))
        .map(|a| a.checked)
        .min();
    let mut out = all.json();
    out["exposed_by"] = EXPOSURES.iter().zip(by).map(|(e, n)| (e.name().to_owned(), json!(n))).collect();
    out["types"] = json!({"Regular": regular.json(), "Evo": evo.json()});
    out["checked"] = json!(checked);
    Ok(out)
}

/// Asks Hyphen, telling an answer about one address (skip it) from Hyphen being down or limiting us (stop the round).
pub(crate) struct Hyphen<'a> {
    ctx: &'a NetCtx,
    client: &'a reqwest::Client,
    unreachable: u32,
}

impl<'a> Hyphen<'a> {
    pub(crate) fn new(ctx: &'a NetCtx, client: &'a reqwest::Client) -> Self {
        Hyphen { ctx, client, unreachable: 0 }
    }

    /// `Ok(None)`: no usable answer for this path, go on with the next. `Err`: stop the round. Paces requests.
    pub(crate) async fn get(&mut self, path: &str) -> Result<Option<Value>> {
        tokio::time::sleep(PACE).await;
        let net = self.ctx.net.name();
        // A request that times out may be this one alone; a few in a row, Hyphen itself.
        let resp = match self.client.get(format!("{}{path}", self.ctx.net.hyphen_api())).send().await {
            Ok(r) => {
                self.unreachable = 0;
                r
            }
            Err(e) if self.unreachable < 2 => {
                self.unreachable += 1;
                tracing::debug!(net, "hyphen {path}: {e:#}");
                return Ok(None);
            }
            Err(e) => return Err(e).context("hyphen"),
        };
        let status = resp.status();
        if status.is_server_error() || status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            bail!("hyphen: HTTP {status}");
        }
        if !status.is_success() {
            tracing::debug!(net, "hyphen {path}: HTTP {status}");
            return Ok(None);
        }
        match resp.json::<Value>().await {
            Ok(v) => Ok(Some(v)),
            Err(e) => {
                tracing::debug!(net, "hyphen {path}: {e:#}");
                Ok(None)
            }
        }
    }
}

pub(crate) fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("dash-nodes (radar.dashhq.org)")
        .build()
        .expect("http client")
}

pub async fn run(ctx: Arc<NetCtx>) {
    let client = client();
    loop {
        while !ctx.mn_loaded.load(std::sync::atomic::Ordering::Acquire) {
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
        if let Err(e) = fill_collateral(&ctx).await {
            tracing::warn!(net = ctx.net.name(), "collateral scripts: {e:#}");
        }
        // Hyphen down or limiting us: leave the large addresses for the next round.
        match check_spent(&ctx, &client).await {
            Err(e) => tracing::warn!(net = ctx.net.name(), "collateral spends: {e:#}"),
            Ok(()) => {
                if let Err(e) = crate::rich::round(&ctx, &client).await {
                    tracing::warn!(net = ctx.net.name(), "large addresses: {e:#}");
                }
            }
        }
        tokio::time::sleep(ROUND).await;
    }
}

/// The address and script type of a gettxout answer (null once the output is spent).
fn parse_txout(v: &Value) -> Option<(Option<String>, String)> {
    let spk = v.get("scriptPubKey")?;
    let kind = spk["type"].as_str()?.to_owned();
    let address = spk["address"].as_str().or_else(|| spk["addresses"][0].as_str()).map(str::to_owned);
    Some((address, kind))
}

/// Looks up the collateral output of each registered masternode we haven't yet, in dashd's UTXO set
/// (`protx list` names the address only with a txindex, which a pruned dashd can't have).
async fn fill_collateral(ctx: &NetCtx) -> Result<()> {
    let todo: Vec<(String, String)> = ctx
        .db
        .read(|c| {
            Ok(query_all(
                c,
                "SELECT protx, collateral FROM masternodes
                 WHERE removed IS NULL AND collateral IS NOT NULL AND collateral_type IS NULL",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?)
        })
        .await?;
    for chunk in todo.chunks(RPC_CHUNK) {
        let mut asked = Vec::new();
        let mut calls = Vec::new();
        for (protx, outpoint) in chunk {
            let Some((txid, n)) = outpoint.rsplit_once('-') else { continue };
            let Ok(n) = n.parse::<u32>() else { continue };
            asked.push(protx.clone());
            calls.push(("gettxout", json!([txid, n])));
        }
        let answers = match ctx.rpc.batch(&calls).await {
            Ok(a) => a,
            Err(e) => {
                tracing::warn!(net = ctx.net.name(), "collateral scripts: {e:#}");
                continue;
            }
        };
        let found: Vec<(String, Option<String>, String)> = asked
            .into_iter()
            .zip(&answers)
            .filter_map(|(protx, v)| parse_txout(v).map(|(a, t)| (protx, a, t)))
            .collect();
        ctx.db
            .write(move |c| {
                let tx = c.transaction()?;
                {
                    let mut up = tx.prepare_cached(
                        "UPDATE masternodes SET collateral_address = coalesce(?2, collateral_address), collateral_type = ?3
                         WHERE protx = ?1",
                    )?;
                    for (protx, address, kind) in &found {
                        up.execute(params![protx, address, kind])?;
                    }
                }
                tx.commit()?;
                Ok(())
            })
            .await?;
    }
    Ok(())
}

/// What Hyphen's `/address/{address}` says: whether the address ever spent, and at what height.
fn parse_hyphen(address: &str, v: &Value) -> Result<Answer> {
    if v["address"].as_str() != Some(address) {
        bail!("answer for another address");
    }
    let sent: u64 = match &v["totalSent"] {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
    .ok_or_else(|| anyhow!("no totalSent"))?;
    Ok(Answer { spent: sent > 0, height: v["asOfHeight"].as_i64(), checked: db::now() })
}

async fn check_spent(ctx: &NetCtx, client: &reqwest::Client) -> Result<()> {
    let due: Vec<String> = ctx
        .db
        .read(|c| {
            let loaded = load(c)?;
            let candidates = to_check(&loaded);
            let last: HashMap<String, (bool, i64)> =
                query_all(c, "SELECT address, spent, checked FROM collateral_keys", [], |r| {
                    Ok((r.get(0)?, (r.get(1)?, r.get(2)?)))
                })?;
            let now = db::now();
            // Never asked first, then the oldest answers. Ties go in random order, so addresses Hyphen keeps
            // failing on can't hold back the same others every round.
            let mut due: Vec<(i64, &str)> = candidates
                .into_iter()
                .filter_map(|a| match last.get(a) {
                    None => Some((0, a)),
                    Some(&(false, checked)) if checked < now - RECHECK => Some((checked, a)),
                    Some(_) => None,
                })
                .collect();
            due.shuffle(&mut rand::rng());
            due.sort_by_key(|&(checked, _)| checked);
            Ok(due.into_iter().take(PER_ROUND).map(|(_, a)| a.to_owned()).collect())
        })
        .await?;
    let mut hyphen = Hyphen::new(ctx, client);
    for address in due {
        let Some(v) = hyphen.get(&format!("/address/{address}")).await? else { continue };
        let answer = match parse_hyphen(&address, &v) {
            Ok(a) => a,
            Err(e) => {
                tracing::debug!(net = ctx.net.name(), "hyphen {address}: {e:#}");
                continue;
            }
        };
        ctx.db
            .write(move |c| {
                c.execute(
                    "INSERT INTO collateral_keys (address, spent, checked, height) VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(address) DO UPDATE SET spent = max(spent, excluded.spent),
                        checked = excluded.checked, height = excluded.height",
                    params![address, answer.spent, answer.checked, answer.height],
                )?;
                Ok(())
            })
            .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const P1: &str = "aa01";
    const P2: &str = "bb02";
    const P3: &str = "cc03";

    fn mn(protx: &str, outpoint: &str, address: Option<&str>) -> Collateral {
        Collateral {
            protx: protx.into(),
            outpoint: Some(outpoint.into()),
            address: address.map(Into::into),
            script_type: Some("pubkeyhash".into()),
            registered: Some(100),
            ..Default::default()
        }
    }

    fn unspent(addrs: &[&str]) -> HashMap<String, Answer> {
        addrs.iter().map(|a| (a.to_string(), Answer { spent: false, height: Some(100), checked: 0 })).collect()
    }

    fn with(rows: &[Collateral], answers: HashMap<String, Answer>) -> Loaded {
        Loaded { rows: rows.to_vec(), answers, past_keys: Vec::new() }
    }

    fn names(v: &Verdict) -> Vec<&'static str> {
        v.exposed_by.iter().map(|e| e.name()).collect()
    }

    #[test]
    fn external_collateral_is_exposed_by_its_registration() {
        let rows = [mn(P1, "ffff-1", None)];
        let v = &assess(&with(&rows, HashMap::new()))[P1];
        assert_eq!(names(v), ["registration"]);
        assert_eq!(v.safe, Some(false));
    }

    #[test]
    fn own_collateral_is_safe_only_once_hyphen_says_unspent() {
        let rows = [mn(P1, &format!("{P1}-0"), Some("Xa"))];
        assert_eq!(assess(&with(&rows, HashMap::new()))[P1].safe, None);
        assert_eq!(assess(&with(&rows, unspent(&["Xa"])))[P1], Verdict { safe: Some(true), ..Default::default() });
        let spent = HashMap::from([("Xa".to_string(), Answer { spent: true, height: Some(1), checked: 0 })]);
        assert_eq!(names(&assess(&with(&rows, spent))[P1]), ["spent"]);
        assert_eq!(to_check(&with(&rows, HashMap::new())), HashSet::from(["Xa"]));
    }

    #[test]
    fn an_index_behind_the_registration_or_without_a_height_proves_nothing() {
        let rows = [mn(P1, &format!("{P1}-0"), Some("Xa"))];
        for height in [Some(99), None] {
            let behind = HashMap::from([("Xa".to_string(), Answer { spent: false, height, checked: 0 })]);
            assert_eq!(assess(&with(&rows, behind))[P1].safe, None);
        }
    }

    #[test]
    fn a_key_another_masternode_has_since_replaced_still_counts() {
        let rows = [mn(P1, &format!("{P1}-0"), Some("Xa"))];
        let mut loaded = with(&rows, unspent(&["Xa"]));
        loaded.past_keys = vec!["Xa".into()];
        assert_eq!(names(&assess(&loaded)[P1]), ["key_reuse"]);
        assert!(to_check(&loaded).is_empty());
    }

    #[test]
    fn a_registration_signed_at_the_same_address_exposes_the_others() {
        let mut removed = mn(P3, "eeee-0", Some("Xb"));
        removed.removed = true;
        let rows = [
            mn(P1, &format!("{P1}-0"), Some("Xa")),
            mn(P2, "dddd-0", Some("Xa")),
            removed,
            mn("dd04", "dd04-1", Some("Xb")),
        ];
        let v = assess(&with(&rows, unspent(&["Xa", "Xb"])));
        assert_eq!(names(&v[P1]), ["registration"]);
        assert_eq!(names(&v["dd04"]), ["registration"]);
        assert!(!v.contains_key(P3));
        assert!(to_check(&with(&rows, HashMap::new())).is_empty());
    }

    #[test]
    fn a_collateral_key_that_is_another_masternodes_owner_or_voting_key_is_exposed() {
        let mut other = mn(P2, "dddd-0", Some("Xo"));
        other.keys = vec!["Xq".into(), "Xa".into()];
        let rows = [mn(P1, &format!("{P1}-0"), Some("Xa")), other];
        assert_eq!(names(&assess(&with(&rows, unspent(&["Xa"])))[P1]), ["key_reuse"]);
        assert!(to_check(&with(&rows, HashMap::new())).is_empty());
    }

    #[test]
    fn a_bare_pubkey_collateral_is_exposed_and_a_shared_one_has_no_key() {
        let mut p2pk = mn(P1, &format!("{P1}-0"), None);
        p2pk.script_type = Some("pubkey".into());
        let mut shared = mn(P2, &format!("{P2}-0"), None);
        shared.script_type = Some("nonstandard".into());
        let rows = [p2pk, shared];
        let v = assess(&with(&rows, HashMap::new()));
        assert_eq!(names(&v[P1]), ["p2pk"]);
        assert_eq!(v[P2], Verdict { keyless: true, ..Default::default() });
        assert_eq!(v[P2].json(), json!({"safe": null, "exposed_by": [], "keyless": true}));
        assert!(to_check(&with(&rows, HashMap::new())).is_empty());
    }

    #[test]
    fn summary_counts_nodes_and_collateral() {
        let c = db::open_memory();
        for (protx, ty, outpoint, addr, owner) in [
            (P1, "Regular", "ffff-1", "Xa", "Xo1,Xc"),
            (P2, "Evo", "bb02-0", "Xb", "Xo2"),
            (P3, "Regular", "cc03-0", "Xc", "Xo3"),
        ] {
            c.execute(
                "INSERT INTO masternodes (protx, type, collateral, collateral_address, collateral_type, owner_address,
                    registered_height, first_seen, updated)
                 VALUES (?1, ?2, ?3, ?4, 'pubkeyhash', ?5, 10, 0, 0)",
                params![protx, ty, outpoint, addr, owner],
            )
            .unwrap();
        }
        let now = db::now();
        c.execute("INSERT INTO collateral_keys VALUES ('Xb', 0, ?1, 10), ('Xc', 0, ?1, 10)", [now - 60]).unwrap();
        let s = summary(&c).unwrap();
        assert_eq!(s["masternodes"], 3);
        assert_eq!((s["safe"].as_i64(), s["exposed"].as_i64(), s["unknown"].as_i64()), (Some(1), Some(2), Some(0)));
        assert_eq!(s["collateral"], json!({"safe": 4000, "exposed": 2000, "unknown": 0, "keyless": 0}));
        assert_eq!(s["exposed_by"], json!({"registration": 1, "spent": 0, "p2pk": 0, "key_reuse": 1}));
        assert_eq!(s["types"]["Evo"]["safe"], 1);
        assert_eq!(s["checked"], now - 60);
        let all = verdicts(&c).unwrap();
        for p in [P1, P2, P3] {
            assert_eq!(verdict(&c, p).unwrap().as_ref(), all.get(p));
        }

        c.execute(
            "INSERT INTO mn_changes (ts, protx, field, old, new) VALUES (0, ?1, 'voting_address', 'Xq,Xb', 'Xv')",
            [P3],
        )
        .unwrap();
        assert_eq!(verdicts(&c).unwrap()[P2].exposed_by, [Exposure::KeyReuse]);
        assert_eq!(summary(&c).unwrap()["checked"], json!(null));
        c.execute("DELETE FROM mn_changes", []).unwrap();

        c.execute("UPDATE collateral_keys SET checked = ?1 WHERE address = 'Xb'", [now - STALE - 1]).unwrap();
        assert_eq!(verdict(&c, P2).unwrap().unwrap().safe, None);
    }

    #[test]
    fn parses_gettxout_and_hyphen() {
        let v = json!({"scriptPubKey": {"type": "pubkeyhash", "address": "Xa"}});
        assert_eq!(parse_txout(&v), Some((Some("Xa".into()), "pubkeyhash".into())));
        let old = json!({"scriptPubKey": {"type": "pubkeyhash", "addresses": ["Xa"]}});
        assert_eq!(parse_txout(&old), Some((Some("Xa".into()), "pubkeyhash".into())));
        assert_eq!(parse_txout(&json!({"scriptPubKey": {"type": "pubkey"}})), Some((None, "pubkey".into())));
        assert_eq!(parse_txout(&Value::Null), None);
        let a = parse_hyphen("Xa", &json!({"address": "Xa", "totalSent": 0, "asOfHeight": 5})).unwrap();
        assert_eq!((a.spent, a.height), (false, Some(5)));
        let h = json!({"address": "Xa", "totalSent": "84263730536"});
        assert!(parse_hyphen("Xa", &h).unwrap().spent);
        assert!(parse_hyphen("Xb", &h).is_err());
    }
}
