#!/usr/bin/env bash
# Identification en LECTURE SEULE d'un compte Polymarket à partir de son adresse publique (aucune clé, aucune
# transaction) : type de wallet déduit du contrat on-chain (Polygon), solde pUSD on-chain, profil et valeur des
# positions via les API publiques Polymarket. Adresses de référence : docs.polymarket.com/resources/contracts
# (consultées le 2026-12-03). Le type définitif est confirmé par le SDK une fois un signer configuré.
# Usage : deploy/scripts/inspect-wallet.sh 0x<adresse> [URL_RPC_POLYGON]
set -euo pipefail
addr="${1:?adresse 0x… requise}"
[[ "$addr" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "Adresse invalide" >&2; exit 2; }
exec python3 -I - "$addr" "${2:-${POLYGON_RPC_URL:-}}" <<'PY'
import json, sys, urllib.request

addr = sys.argv[1].lower()
rpcs = [u for u in [sys.argv[2]] if u] + ["https://polygon-rpc.com", "https://polygon-bor-rpc.publicnode.com", "https://1rpc.io/matic"]
DEPOSIT_BEACON = "0x7a18edfe055488a3128f01f563e5b479d92ffc3a"
PUSD = "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb"
BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50"
IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"

def http_json(url, body=None, timeout=15):
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json", "User-Agent": "dtrader-inspect"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())

rpc_url = None
def rpc(method, params):
    global rpc_url
    for u in ([rpc_url] if rpc_url else rpcs):
        try:
            res = http_json(u, {"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
            if "result" in res:
                rpc_url = u
                return res["result"]
        except Exception:
            continue
    raise RuntimeError("aucun nœud RPC Polygon joignable")

def call(to, data):
    try:
        return rpc("eth_call", [{"to": to, "data": data}, "latest"])
    except Exception:
        return None

def word_addr(hexstr):
    h = (hexstr or "0x")[2:].rjust(64, "0")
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

out = {"adresse": addr}
try:
    out["reseau"] = "Polygon PoS (137)" if int(rpc("eth_chainId", []), 16) == 137 else "réseau inattendu"
    code = rpc("eth_getCode", [addr, "latest"])
    if code in ("0x", "0x0", None):
        out["type"] = "EOA (compte externe, pas de smart wallet à cette adresse)"
    else:
        beacon = word_addr(rpc("eth_getStorageAt", [addr, BEACON_SLOT, "latest"]))
        impl = word_addr(rpc("eth_getStorageAt", [addr, IMPL_SLOT, "latest"]))
        version = dec_string(call(addr, "0xffa1ad74") or "0x")
        if beacon == DEPOSIT_BEACON:
            out["type"] = "Deposit Wallet (proxy beacon) : session key possible"
        elif version and version[:1].isdigit():
            owners = dec_addr_array(call(addr, "0xa0e67e2b") or "0x")
            thr = call(addr, "0xe75235b8")
            out["type"] = f"Safe Wallet {version} (ancien type, MetaMask/Rabby) : session key non disponible"
            out["proprietaires"] = owners
            out["seuil"] = int(thr, 16) if thr else None
        elif code.startswith("0x363d3d373d3d3d363d73"):
            out["type"] = "Proxy Wallet Polymarket (ancien type, connexion e-mail/Google) : session key non disponible"
            out["implementation"] = "0x" + code[22:62]
        elif impl != "0x" + "0" * 40:
            out["type"] = "proxy ERC-1967 (Deposit Wallet UUPS antérieur au 29/06/2026 probable) : à confirmer par le SDK"
            out["implementation"] = impl
        else:
            out["type"] = "contrat non reconnu : à confirmer par le SDK"
        out["taille_code_octets"] = (len(code) - 2) // 2
    bal = call(PUSD, "0x70a08231" + addr[2:].rjust(64, "0"))
    dec = call(PUSD, "0x313ce567")
    if bal and dec:
        d = int(dec, 16)
        out["pusd_onchain"] = f"{int(bal, 16) / 10**d:.{d}f}".rstrip("0").rstrip(".") or "0"
    out["rpc"] = rpc_url
except Exception as e:
    out["onchain"] = f"indisponible ({e})"
try:
    p = http_json(f"https://gamma-api.polymarket.com/public-profile?address={addr}")
    out["profil_polymarket"] = {k: p.get(k) for k in ("name", "proxyWallet", "createdAt") if k in p}
except Exception as e:
    out["profil_polymarket"] = f"indisponible ({type(e).__name__})"
try:
    v = http_json(f"https://data-api.polymarket.com/v2/value?user={addr}")
    data = v.get("data", v) if isinstance(v, dict) else {}
    out["valeur_positions_data_api_v2"] = data.get("value") if isinstance(data, dict) else None
except Exception as e:
    out["valeur_positions_data_api_v2"] = f"indisponible ({type(e).__name__})"
print(json.dumps(out, ensure_ascii=False, indent=2))
PY
