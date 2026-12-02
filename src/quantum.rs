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
//!
//! Consensus keeps the owner and voting keys apart from the collateral key (`bad-protx-collateral-reuse`),
//! so their signatures on Core or Platform expose nothing here. Off-chain disclosure doesn't count. Not
//! seen: the same key under its other encoding, or inside some other script.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

use crate::db::{self, query_all};
use crate::state::NetCtx;

const ROUND: Duration = Duration::from_secs(600);
/// How long a "never spent" answer stands before the address is asked about again.
const RECHECK: i64 = 6 * 3600;
const PER_ROUND: i64 = 200;
const RPC_CHUNK: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Exposure {
    Registration,
    Spent,
    P2pk,
}

impl Exposure {
    pub fn name(self) -> &'static str {
        match self {
            Exposure::Registration => "registration",
            Exposure::Spent => "spent",
            Exposure::P2pk => "p2pk",
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Collateral {
    pub protx: String,
    pub evo: bool,
    /// `txid-index`.
    pub outpoint: Option<String>,
    pub address: Option<String>,
    /// gettxout's `scriptPubKey.type`.
    pub script_type: Option<String>,
    pub removed: bool,
}

impl Collateral {
    /// Whether the ProRegTx names an output that already existed (and so carries the collateral key's
    /// signature). A collateral created by the ProRegTx itself has the ProTx hash as its txid.
    fn external(&self) -> Option<bool> {
        let (txid, _) = self.outpoint.as_deref()?.rsplit_once('-')?;
        Some(!txid.eq_ignore_ascii_case(&self.protx))
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Verdict {
    pub exposed_by: Vec<Exposure>,
    /// `None` until we know the address and Hyphen has answered whether it ever spent.
    pub safe: Option<bool>,
}

impl Verdict {
    pub fn json(&self) -> Value {
        json!({"safe": self.safe, "exposed_by": self.exposed_by.iter().map(|e| e.name()).collect::<Vec<_>>()})
    }
}

/// Addresses some registration (of a listed or removed masternode) signed with the collateral key.
fn signed_addresses(rows: &[Collateral]) -> HashSet<&str> {
    rows.iter().filter(|r| r.external() == Some(true)).filter_map(|r| r.address.as_deref()).collect()
}

/// Verdicts for the registered masternodes in `rows`. `spent`: what Hyphen said about each address.
pub fn assess(rows: &[Collateral], spent: &HashMap<String, bool>) -> HashMap<String, Verdict> {
    let signed = signed_addresses(rows);
    rows.iter()
        .filter(|r| !r.removed)
        .map(|r| {
            let addr = r.address.as_deref();
            let spent = addr.and_then(|a| spent.get(a).copied());
            let mut exposed_by = Vec::new();
            if r.external() == Some(true) || addr.is_some_and(|a| signed.contains(a)) {
                exposed_by.push(Exposure::Registration);
            }
            if spent == Some(true) {
                exposed_by.push(Exposure::Spent);
            }
            if r.script_type.as_deref() == Some("pubkey") {
                exposed_by.push(Exposure::P2pk);
            }
            let safe = if !exposed_by.is_empty() {
                Some(false)
            } else if spent == Some(false) {
                Some(true)
            } else {
                None
            };
            (r.protx.clone(), Verdict { exposed_by, safe })
        })
        .collect()
}

/// Addresses whose answer only Hyphen can give: nothing on chain we can see exposes them.
fn to_check(rows: &[Collateral]) -> HashSet<&str> {
    let signed = signed_addresses(rows);
    rows.iter()
        .filter(|r| !r.removed && r.external() == Some(false) && r.script_type.as_deref() != Some("pubkey"))
        .filter_map(|r| r.address.as_deref())
        .filter(|a| !signed.contains(a))
        .collect()
}

fn load(c: &Connection) -> rusqlite::Result<(Vec<Collateral>, HashMap<String, bool>)> {
    load_where(c, "1", [])
}

fn load_where(
    c: &Connection,
    filter: &str,
    params: impl rusqlite::Params + Copy,
) -> rusqlite::Result<(Vec<Collateral>, HashMap<String, bool>)> {
    let rows = query_all(
        c,
        &format!(
            "SELECT protx, type, collateral, collateral_address, collateral_type, removed IS NOT NULL
             FROM masternodes WHERE {filter}"
        ),
        params,
        |r| {
            Ok(Collateral {
                protx: r.get(0)?,
                evo: r.get::<_, String>(1)? == "Evo",
                outpoint: r.get(2)?,
                address: r.get(3)?,
                script_type: r.get(4)?,
                removed: r.get(5)?,
            })
        },
    )?;
    let spent = query_all(c, "SELECT address, spent FROM collateral_keys", [], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok((rows, spent))
}

/// One masternode's verdict, from it and the others at its collateral address.
pub fn verdict(c: &Connection, protx: &str) -> rusqlite::Result<Option<Verdict>> {
    let (rows, spent) = load_where(
        c,
        "protx = ?1 OR collateral_address = (SELECT collateral_address FROM masternodes WHERE protx = ?1)",
        [protx],
    )?;
    Ok(assess(&rows, &spent).remove(protx))
}

/// Every registered masternode's verdict, by ProTx hash.
pub fn verdicts(c: &Connection) -> rusqlite::Result<HashMap<String, Verdict>> {
    let (rows, spent) = load(c)?;
    Ok(assess(&rows, &spent))
}

#[derive(Default)]
struct Tally {
    masternodes: i64,
    safe: i64,
    exposed: i64,
    unknown: i64,
    dash: [i64; 3],
}

impl Tally {
    fn add(&mut self, v: &Verdict, dash: i64) {
        self.masternodes += 1;
        let (count, i) = match v.safe {
            Some(true) => (&mut self.safe, 0),
            Some(false) => (&mut self.exposed, 1),
            None => (&mut self.unknown, 2),
        };
        *count += 1;
        self.dash[i] += dash;
    }

    fn json(&self) -> Value {
        json!({
            "masternodes": self.masternodes, "safe": self.safe, "exposed": self.exposed, "unknown": self.unknown,
            "collateral": {"safe": self.dash[0], "exposed": self.dash[1], "unknown": self.dash[2]},
        })
    }
}

/// Network totals: registered masternodes and their collateral (in DASH) by verdict, overall and per
/// type, how many each kind of exposure reaches, and when Hyphen last answered.
pub fn summary(c: &Connection) -> rusqlite::Result<Value> {
    let (rows, spent) = load(c)?;
    let verdicts = assess(&rows, &spent);
    let (mut all, mut regular, mut evo) = (Tally::default(), Tally::default(), Tally::default());
    let mut by: HashMap<&str, i64> = HashMap::new();
    for r in rows.iter().filter(|r| !r.removed) {
        let Some(v) = verdicts.get(&r.protx) else { continue };
        let dash = if r.evo { 4_000 } else { 1_000 };
        all.add(v, dash);
        if r.evo { &mut evo } else { &mut regular }.add(v, dash);
        for e in &v.exposed_by {
            *by.entry(e.name()).or_default() += 1;
        }
    }
    let checked: Option<i64> = c.query_row("SELECT max(checked) FROM collateral_keys", [], |r| r.get(0))?;
    let mut out = all.json();
    out["exposed_by"] = json!({
        "registration": by.get("registration").copied().unwrap_or(0),
        "spent": by.get("spent").copied().unwrap_or(0),
        "p2pk": by.get("p2pk").copied().unwrap_or(0),
    });
    out["types"] = json!({"Regular": regular.json(), "Evo": evo.json()});
    out["checked"] = json!(checked);
    Ok(out)
}

pub async fn run(ctx: Arc<NetCtx>) {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("dash-nodes (radar.dashhq.org)")
        .build()
        .expect("http client");
    loop {
        while !ctx.mn_loaded.load(std::sync::atomic::Ordering::Acquire) {
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
        if let Err(e) = fill_collateral(&ctx).await {
            tracing::warn!(net = ctx.net.name(), "collateral scripts: {e:#}");
        }
        if let Err(e) = check_spent(&ctx, &client).await {
            tracing::warn!(net = ctx.net.name(), "collateral spends: {e:#}");
        }
        tokio::time::sleep(ROUND).await;
    }
}

/// The address and script type of a gettxout answer (null once the output is spent).
pub fn parse_txout(v: &Value) -> Option<(Option<String>, String)> {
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
        let answers = ctx.rpc.batch(&calls).await?;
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
pub fn parse_hyphen(address: &str, v: &Value) -> Result<(bool, Option<i64>)> {
    if v["address"].as_str() != Some(address) {
        bail!("answer for another address");
    }
    let sent = &v["totalSent"];
    let sent: u64 = match sent {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
    .ok_or_else(|| anyhow!("no totalSent"))?;
    Ok((sent > 0, v["asOfHeight"].as_i64()))
}

async fn check_spent(ctx: &NetCtx, client: &reqwest::Client) -> Result<()> {
    let due: Vec<String> = ctx
        .db
        .read(|c| {
            let (rows, _) = load(c)?;
            let candidates = to_check(&rows);
            let fresh: HashSet<String> = query_all(
                c,
                "SELECT address FROM collateral_keys WHERE spent = 1 OR checked >= ?1",
                [db::now() - RECHECK],
                |r| r.get(0),
            )?;
            let mut due: Vec<String> =
                candidates.into_iter().filter(|a| !fresh.contains(*a)).map(str::to_owned).collect();
            due.sort();
            due.truncate(PER_ROUND as usize);
            Ok(due)
        })
        .await?;
    let base = ctx.net.hyphen_api();
    for address in due {
        let url = format!("{base}/address/{address}");
        let resp = client.get(&url).send().await.with_context(|| format!("hyphen {address}"))?;
        if !resp.status().is_success() {
            bail!("hyphen {address}: HTTP {}", resp.status());
        }
        let v: Value = resp.json().await.with_context(|| format!("hyphen {address}"))?;
        let (spent, height) = parse_hyphen(&address, &v).with_context(|| format!("hyphen {address}"))?;
        ctx.db
            .write(move |c| {
                c.execute(
                    "INSERT INTO collateral_keys (address, spent, checked, height) VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(address) DO UPDATE SET spent = max(spent, excluded.spent),
                        checked = excluded.checked, height = excluded.height",
                    params![address, spent, db::now(), height],
                )?;
                Ok(())
            })
            .await?;
        tokio::time::sleep(Duration::from_secs(1)).await;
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
            ..Default::default()
        }
    }

    fn names(v: &Verdict) -> Vec<&'static str> {
        v.exposed_by.iter().map(|e| e.name()).collect()
    }

    #[test]
    fn external_collateral_is_exposed_by_its_registration() {
        let rows = [mn(P1, "ffff-1", None)];
        let v = &assess(&rows, &HashMap::new())[P1];
        assert_eq!(names(v), ["registration"]);
        assert_eq!(v.safe, Some(false));
    }

    #[test]
    fn own_collateral_is_safe_only_once_hyphen_says_unspent() {
        let rows = [mn(P1, &format!("{P1}-0"), Some("Xa"))];
        assert_eq!(assess(&rows, &HashMap::new())[P1].safe, None);
        let unspent = HashMap::from([("Xa".to_string(), false)]);
        assert_eq!(assess(&rows, &unspent)[P1], Verdict { exposed_by: vec![], safe: Some(true) });
        let spent = HashMap::from([("Xa".to_string(), true)]);
        assert_eq!(names(&assess(&rows, &spent)[P1]), ["spent"]);
        assert_eq!(to_check(&rows), HashSet::from(["Xa"]));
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
        let unspent = HashMap::from([("Xa".to_string(), false), ("Xb".to_string(), false)]);
        let v = assess(&rows, &unspent);
        assert_eq!(names(&v[P1]), ["registration"]);
        assert_eq!(names(&v["dd04"]), ["registration"]);
        assert!(!v.contains_key(P3));
        assert!(to_check(&rows).is_empty());
    }

    #[test]
    fn a_bare_pubkey_collateral_is_exposed() {
        let mut r = mn(P1, &format!("{P1}-0"), None);
        r.script_type = Some("pubkey".into());
        let rows = [r];
        assert_eq!(names(&assess(&rows, &HashMap::new())[P1]), ["p2pk"]);
        assert!(to_check(&rows).is_empty());
    }

    #[test]
    fn summary_counts_nodes_and_collateral() {
        let c = db::open_memory();
        for (protx, ty, outpoint, addr) in
            [(P1, "Regular", "ffff-1", "Xa"), (P2, "Evo", "bb02-0", "Xb"), (P3, "Regular", "cc03-0", "Xc")]
        {
            c.execute(
                "INSERT INTO masternodes (protx, type, collateral, collateral_address, collateral_type, first_seen, updated)
                 VALUES (?1, ?2, ?3, ?4, 'pubkeyhash', 0, 0)",
                params![protx, ty, outpoint, addr],
            )
            .unwrap();
        }
        c.execute("INSERT INTO collateral_keys (address, spent, checked, height) VALUES ('Xb', 0, 7, 1)", []).unwrap();
        let s = summary(&c).unwrap();
        assert_eq!(s["masternodes"], 3);
        assert_eq!((s["safe"].as_i64(), s["exposed"].as_i64(), s["unknown"].as_i64()), (Some(1), Some(1), Some(1)));
        assert_eq!(s["collateral"], json!({"safe": 4000, "exposed": 1000, "unknown": 1000}));
        assert_eq!(s["exposed_by"]["registration"], 1);
        assert_eq!(s["types"]["Evo"]["safe"], 1);
        assert_eq!(s["checked"], 7);
        let all = verdicts(&c).unwrap();
        for p in [P1, P2, P3] {
            assert_eq!(verdict(&c, p).unwrap().as_ref(), all.get(p));
        }
    }

    #[test]
    fn parses_gettxout_and_hyphen() {
        let v = json!({"scriptPubKey": {"type": "pubkeyhash", "address": "Xa"}});
        assert_eq!(parse_txout(&v), Some((Some("Xa".into()), "pubkeyhash".into())));
        let old = json!({"scriptPubKey": {"type": "pubkeyhash", "addresses": ["Xa"]}});
        assert_eq!(parse_txout(&old), Some((Some("Xa".into()), "pubkeyhash".into())));
        assert_eq!(parse_txout(&json!({"scriptPubKey": {"type": "pubkey"}})), Some((None, "pubkey".into())));
        assert_eq!(parse_txout(&Value::Null), None);
        let h = json!({"address": "Xa", "totalSent": 0, "asOfHeight": 5});
        assert_eq!(parse_hyphen("Xa", &h).unwrap(), (false, Some(5)));
        let h = json!({"address": "Xa", "totalSent": "84263730536"});
        assert_eq!(parse_hyphen("Xa", &h).unwrap(), (true, None));
        assert!(parse_hyphen("Xb", &h).is_err());
    }
}
