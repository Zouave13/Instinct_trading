#!/usr/bin/env bash
# Identification en LECTURE SEULE d'un compte Polymarket à partir de son adresse publique (aucune clé, aucune
# transaction). Références officielles : @polymarket/client 0.21.0 (production.walletDerivation) et
# docs.polymarket.com/resources/contracts (consultées le 2026-12-03).
#  - réseau : chaque nœud RPC est vérifié (chainId 137 = Polygon PoS) avant usage ; un nœud d'un autre réseau
#    est écarté ;
#  - type : « confirmé » seulement si l'implémentation pointée est l'implémentation officielle (proxy EIP-1167,
#    beacon ou UUPS du Deposit Wallet) ; « probable » (Safe) ; sinon « inconnu » ;
#  - montants : arithmétique décimale exacte ; une source indisponible est signalée comme telle, jamais 0.
# Usage : deploy/scripts/inspect-wallet.sh 0x<adresse> [URL_RPC_POLYGON[,URL2…]]
#         INSPECT_OFFLINE_APIS=1 : n'interroge pas les API Polymarket (tests automatisés).
set -euo pipefail
addr="${1:?adresse 0x… requise}"
[[ "$addr" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "Adresse invalide" >&2; exit 2; }
exec python3 -I - "$addr" "${2:-${POLYGON_RPC_URL:-}}" <<'PY'
import json, re, sys, urllib.request
from datetime import datetime, timezone
from decimal import Decimal

addr = sys.argv[1].lower()
user_rpcs = [u for u in (sys.argv[2] or "").split(",") if u]
RPCS = user_rpcs + ["https://polygon-rpc.com", "https://polygon-bor-rpc.publicnode.com", "https://1rpc.io/matic"]
# Valeurs officielles (SDK @polymarket/client 0.21.0, production.walletDerivation ; contrats Polymarket).
OFFICIAL = {
    "proxyFactory": "0xab45c5a4b0c941a2f231c04c3f49182e1a254052",
    "proxyImplementation": "0x44e999d5c2f66ef0861317f9a4805ac2e90aeb4f",
    "depositWalletBeacon": "0x7a18edfe055488a3128f01f563e5b479d92ffc3a",
    "depositWalletImplementation": "0x58ca52ebe0dadfdf531cde7062e76746de4db1eb",
    "pUSD": "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb",
}
BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50"
IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"
EIP1167 = re.compile(r"^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$")
HEX = re.compile(r"^0x[0-9a-fA-F]*$")

def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")

def http_json(url, body=None, timeout=15):
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json", "User-Agent": "dtrader-inspect"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read(), parse_float=Decimal)

class Rpc:
    def __init__(self):
        self.url = None
        self.rejected = []
    def raw(self, url, method, params):
        res = http_json(url, {"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
        r = res.get("result") if isinstance(res, dict) else None
        if not isinstance(r, str) or not HEX.match(r):
            raise ValueError(f"réponse malformée pour {method}")
        return r
    def select(self):
        for u in RPCS:
            try:
                cid = int(self.raw(u, "eth_chainId", []), 16)
            except Exception as e:
                self.rejected.append({"rpc": u, "raison": type(e).__name__})
                continue
            if cid != 137:
                self.rejected.append({"rpc": u, "raison": f"chainId {cid} (Polygon attendu : 137)"})
                continue
            self.url = u
            return True
        return False
    def call(self, method, params):
        return self.raw(self.url, method, params)

def word_addr(h):
    h = h[2:].rjust(64, "0")
    return "0x" + h[-40:]

def dec_string(r):
    try:
        b = bytes.fromhex(r[2:]); off = int.from_bytes(b[0:32], "big"); n = int.from_bytes(b[off:off+32], "big")
        return b[off+32:off+32+n].decode()
    except Exception:
        return None

def dec_addr_array(r):
    try:
        b = bytes.fromhex(r[2:]); off = int.from_bytes(b[0:32], "big"); n = int.from_bytes(b[off:off+32], "big")
        return ["0x" + b[off+32+32*i+12:off+64+32*i].hex() for i in range(n)]
    except Exception:
        return None

out = {"adresse": addr, "horodatage_utc": now(), "sources": []}
rpc = Rpc()
if not rpc.select():
    out["onchain"] = "indisponible : aucun nœud RPC Polygon (chainId 137) joignable"
    out["rpc_ecartes"] = rpc.rejected
else:
    out["reseau"] = "Polygon PoS (chainId 137 vérifié)"
    out["sources"].append(f"RPC {rpc.url}")
    if rpc.rejected:
        out["rpc_ecartes"] = rpc.rejected
    try:
        code = rpc.call("eth_getCode", [addr, "latest"]).lower()
        if code in ("0x", "0x0"):
            out["type"] = {"valeur": "EOA (aucun contrat à cette adresse)", "certitude": "confirmé"}
        else:
            out["taille_code_octets"] = (len(code) - 2) // 2
            m = EIP1167.match(code)
            beacon = word_addr(rpc.call("eth_getStorageAt", [addr, BEACON_SLOT, "latest"]))
            impl_slot = word_addr(rpc.call("eth_getStorageAt", [addr, IMPL_SLOT, "latest"]))
            if m and "0x" + m.group(1) == OFFICIAL["proxyImplementation"]:
                out["type"] = {"valeur": "Proxy Wallet Polymarket (ancien type)", "certitude": "confirmé",
                               "preuve": "clone EIP-1167 exact de l'implémentation officielle " + OFFICIAL["proxyImplementation"]}
            elif m:
                out["type"] = {"valeur": "clone EIP-1167 d'une implémentation NON officielle", "certitude": "inconnu",
                               "implementation": "0x" + m.group(1)}
            elif beacon == OFFICIAL["depositWalletBeacon"]:
                out["type"] = {"valeur": "Deposit Wallet (proxy beacon)", "certitude": "confirmé", "preuve": "beacon officiel " + beacon}
            elif impl_slot == OFFICIAL["depositWalletImplementation"]:
                out["type"] = {"valeur": "Deposit Wallet (UUPS, antérieur au 29/06/2026)", "certitude": "confirmé", "preuve": "implémentation officielle " + impl_slot}
            else:
                try:
                    version = dec_string(rpc.call("eth_call", [{"to": addr, "data": "0xffa1ad74"}, "latest"]))
                except Exception:
                    version = None
                if version and version[:1].isdigit():
                    owners = None
                    try:
                        owners = dec_addr_array(rpc.call("eth_call", [{"to": addr, "data": "0xa0e67e2b"}, "latest"]))
                    except Exception:
                        pass
                    out["type"] = {"valeur": f"Safe {version} (ancien type)", "certitude": "probable", "proprietaires": owners}
                else:
                    out["type"] = {"valeur": "contrat non reconnu", "certitude": "inconnu"}
        session_key = out.get("type", {}).get("valeur", "").startswith("Deposit Wallet")
        out["session_key_possible"] = "oui (Deposit Wallet)" if session_key else "non (réservée aux Deposit Wallets selon la documentation)"
    except Exception as e:
        out["type"] = {"valeur": f"indisponible ({type(e).__name__})", "certitude": "inconnu"}
    try:
        bal = rpc.call("eth_call", [{"to": OFFICIAL["pUSD"], "data": "0x70a08231" + addr[2:].rjust(64, "0")}, "latest"])
        dec = int(rpc.call("eth_call", [{"to": OFFICIAL["pUSD"], "data": "0x313ce567"}, "latest"]), 16)
        out["pusd_onchain"] = {"montant": str(Decimal(int(bal, 16)) / (Decimal(10) ** dec)), "decimales": dec,
                               "note": "solde on-chain du wallet ; le disponible pour trader exige le CLOB authentifié (ordres ouverts, allowances)"}
    except Exception as e:
        out["pusd_onchain"] = f"indisponible ({type(e).__name__})"

import os
if os.environ.get("INSPECT_OFFLINE_APIS") == "1":
    print(json.dumps(out, ensure_ascii=False, indent=2))
    sys.exit(0)
try:
    p = http_json(f"https://gamma-api.polymarket.com/public-profile?address={addr}")
    pw = (p.get("proxyWallet") or "").lower() if isinstance(p, dict) else ""
    out["profil_polymarket"] = {k: p.get(k) for k in ("name", "proxyWallet", "createdAt") if isinstance(p, dict) and k in p}
    out["role_adresse"] = "wallet du compte (proxyWallet du profil)" if pw == addr else ("autre adresse que le wallet du profil" if pw else "inconnu")
    out["sources"].append("gamma-api.polymarket.com/public-profile")
except Exception as e:
    out["profil_polymarket"] = f"indisponible ({type(e).__name__})"
try:
    v = http_json(f"https://data-api.polymarket.com/v2/value?user={addr}")
    data = v.get("data", v) if isinstance(v, dict) else {}
    val = data.get("value") if isinstance(data, dict) else None
    out["valeur_positions"] = {"montant": str(Decimal(str(val))), "source": "data-api v2 /value (estimation)"} if val is not None else "indisponible (réponse sans valeur)"
    out["sources"].append("data-api.polymarket.com/v2/value")
except Exception as e:
    out["valeur_positions"] = f"indisponible ({type(e).__name__})"
print(json.dumps(out, ensure_ascii=False, indent=2))
PY
