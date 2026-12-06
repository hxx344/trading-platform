"""Fixed read-only Variational HTTP bridge. Credentials are read only from stdin.

Based on project_aggregation modules/monitor/server/variational-request.py at 8470785. Exit 3 identifies
a socket timeout; all other failures exit 2 without emitting details. Run as `python3 -I -B` by src/monitor/variational-transport.ts.
"""
import base64
import json
import math
import re
import socket
import sys
import urllib.error
import urllib.parse
import urllib.request

ORIGIN = "https://omni.variational.io"
REFRESH_URL = ORIGIN + "/api/auth/refresh"
ORDER_URL = ORIGIN + "/api/orders/new/market"
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36"
STATIC_PATHS = {
    "/api/me": "GET",
    "/api/quotes/indicative": "POST",
    "/api/auth/refresh": "POST",
    "/api/portfolio?compute_margin=true": "GET",
    "/api/positions": "GET",
    "/api/orders/new/market": "POST",
}
MAX_INPUT_BYTES = 32_768
MAX_BODY_BYTES = 2_000_000
RESPONSE_HEADERS = ("content-type", "x-omni-auth", "cf-mitigated")
UNDERLYING = re.compile(r"[A-Z0-9]{1,16}\Z")
ORDERS_ID = re.compile(r"[A-Za-z0-9_-]{1,128}\Z")
QUOTE_ID = re.compile(r"[A-Za-z0-9_.:-]{1,128}\Z")
STATUS_WORD = re.compile(r"[a-z_]{1,32}\Z")
LIMIT_NUM = re.compile(r"(?:[1-9][0-9]?|100)\Z")
OFFSET_NUM = re.compile(r"(?:0|[1-9][0-9]{0,14})\Z")
QTY = re.compile(r"(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,8})?\Z")
COOKIE = re.compile(r"vr-token=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\Z")
JWT_VALUE = re.compile(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\Z")
LL_VALUE = re.compile(r"[A-Za-z0-9._~+/-]{16,4094}={0,2}\Z")
EVM_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}\Z")
LL_ADDR_COOKIE = re.compile(r"vr-ll-token-0x[0-9a-f]{40}\Z")
SET_COOKIE_ALLOWED = re.compile(r"(?:vr-token|vr-ll-token(?:-0x[0-9a-f]{40})?)=", re.IGNORECASE)


def resolve_allowed_url(raw_url):
    if not isinstance(raw_url, str) or not raw_url.startswith(ORIGIN + "/"):
        raise ValueError()
    path_and_query = raw_url[len(ORIGIN):]
    if path_and_query in STATIC_PATHS:
        return STATIC_PATHS[path_and_query], False
    parsed = urllib.parse.urlsplit(raw_url)
    if parsed.scheme + "://" + parsed.netloc != ORIGIN or parsed.fragment:
        raise ValueError()
    if parsed.path == "/api/funding/v2":
        pairs = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True, strict_parsing=True)
        if len(pairs) != 2:
            raise ValueError()
        mapping = dict(pairs)
        if len(mapping) != 2:
            raise ValueError()
        underlying = mapping.get("underlying")
        inst_type = mapping.get("instrument_type")
        if not underlying or UNDERLYING.fullmatch(underlying) is None:
            raise ValueError()
        if inst_type not in ("perpetual_rwa_future", "perpetual_future"):
            raise ValueError()
        if parsed.query != f"underlying={underlying}&instrument_type={inst_type}":
            raise ValueError()
        return "GET", True
    if parsed.path == "/api/orders/v2":
        if parsed.query:
            pairs = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True, strict_parsing=True)
            seen = set()
            for key, val in pairs:
                if key in seen:
                    raise ValueError()
                seen.add(key)
                if key in ("rfq_id", "order_id"):
                    if ORDERS_ID.fullmatch(val) is None:
                        raise ValueError()
                elif key == "underlying":
                    if UNDERLYING.fullmatch(val) is None:
                        raise ValueError()
                elif key in ("status", "order_by"):
                    if STATUS_WORD.fullmatch(val) is None:
                        raise ValueError()
                elif key == "order":
                    if val not in ("asc", "desc"):
                        raise ValueError()
                elif key == "limit":
                    if LIMIT_NUM.fullmatch(val) is None:
                        raise ValueError()
                elif key == "offset":
                    if OFFSET_NUM.fullmatch(val) is None:
                        raise ValueError()
                else:
                    raise ValueError()
        return "GET", False
    raise ValueError()


def validate_refresh_cookie(cookie, connected_address):
    if not isinstance(cookie, str) or len(cookie) < 16 or len(cookie) > 16_384:
        raise ValueError()
    if connected_address is not None and (not isinstance(connected_address, str) or EVM_ADDRESS.fullmatch(connected_address) is None):
        raise ValueError()
    parts = cookie.split("; ")
    if not parts:
        raise ValueError()
    seen = {}
    addr_ll_suffix = None
    for part in parts:
        if not part or part.strip() != part:
            raise ValueError()
        eq = part.find("=")
        if eq <= 0:
            raise ValueError()
        key, val = part[:eq], part[eq + 1:]
        if key in seen:
            raise ValueError()
        if key == "vr-token":
            if len(val) > 8192 or JWT_VALUE.fullmatch(val) is None:
                raise ValueError()
        elif key == "vr-ll-token":
            if not (16 <= len(val) <= 4096) or LL_VALUE.fullmatch(val) is None:
                raise ValueError()
        elif key == "vr-connected-address":
            if EVM_ADDRESS.fullmatch(val) is None:
                raise ValueError()
        elif LL_ADDR_COOKIE.fullmatch(key) is not None:
            if addr_ll_suffix is not None or not (16 <= len(val) <= 4096) or LL_VALUE.fullmatch(val) is None:
                raise ValueError()
            addr_ll_suffix = key[len("vr-ll-token-"):]
        else:
            raise ValueError()
        seen[key] = val
    ll_token = seen.get("vr-ll-token")
    if not ll_token:
        raise ValueError()
    if addr_ll_suffix is not None and seen.get("vr-ll-token-" + addr_ll_suffix) != ll_token:
        raise ValueError()
    cookie_address = seen.get("vr-connected-address")
    if connected_address is not None:
        if cookie_address is not None and cookie_address != connected_address:
            raise ValueError()
        if addr_ll_suffix is not None and addr_ll_suffix != connected_address.lower():
            raise ValueError()
    elif cookie_address is not None or addr_ll_suffix is not None:
        raise ValueError()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def indicative_instrument(instrument):
    """The only instruments a quote may name, rebuilt field by field: the oil pair, the Var/Lighter shapes,
    and verified equity/ETF RWA perpetuals (src/monitor/variational-transport.ts checks the same)."""
    if not isinstance(instrument, dict) or instrument.get("settlement_asset") != "USDC":
        raise ValueError()
    underlying = instrument.get("underlying")
    if not isinstance(underlying, str) or UNDERLYING.fullmatch(underlying) is None:
        raise ValueError()
    kind, interval = instrument.get("kind"), instrument.get("funding_interval_s")
    if (instrument.get("instrument_type") == "perpetual_rwa_future" and isinstance(kind, str) and kind in ("commodity", "equity", "etf")
            and set(instrument) == {"underlying", "instrument_type", "settlement_asset", "kind"}):
        return {"underlying": underlying, "instrument_type": "perpetual_rwa_future", "settlement_asset": "USDC", "kind": kind}
    if (instrument.get("instrument_type") == "perpetual_future" and type(interval) is int and interval == 3600
            and set(instrument) == {"underlying", "instrument_type", "settlement_asset", "funding_interval_s"}):
        return {"underlying": underlying, "instrument_type": "perpetual_future", "settlement_asset": "USDC", "funding_interval_s": 3600}
    raise ValueError()


def market_order_body(submitted):
    if not isinstance(submitted, dict) or set(submitted) != {"quote_id", "side", "max_slippage", "is_reduce_only"}:
        raise ValueError()
    quote_id = submitted["quote_id"]
    side = submitted["side"]
    max_slippage = submitted["max_slippage"]
    is_reduce_only = submitted["is_reduce_only"]
    if not isinstance(quote_id, str) or QUOTE_ID.fullmatch(quote_id) is None:
        raise ValueError()
    if side not in ("buy", "sell"):
        raise ValueError()
    if isinstance(max_slippage, bool) or not isinstance(max_slippage, (int, float)) or not math.isfinite(max_slippage) or max_slippage <= 0 or max_slippage > 0.1:
        raise ValueError()
    if not isinstance(is_reduce_only, bool):
        raise ValueError()
    return {"quote_id": quote_id, "side": side, "max_slippage": max_slippage, "is_reduce_only": is_reduce_only}


def request_definition(value):
    if not isinstance(value, dict) or set(value) != {"url", "method", "headers", "body"}:
        raise ValueError()
    method, is_public_funding = resolve_allowed_url(value["url"])
    if value["method"] != method or not isinstance(value["headers"], dict):
        raise ValueError()
    headers = value["headers"]
    is_refresh = value["url"] == REFRESH_URL
    is_order = value["url"] == ORDER_URL
    allow_context_headers = (not is_public_funding) and value["url"] != (ORIGIN + "/api/me")
    expected = {"Accept": "application/json", "User-Agent": USER_AGENT,
                "Cache-Control": "no-cache", "Referer": ORIGIN + "/"}
    if method == "POST":
        expected["Content-Type"] = "application/json"
    if is_refresh:
        expected["Origin"] = ORIGIN
        connected_address = headers.get("Vr-Connected-Address")
        if "Vr-Connected-Address" in headers:
            if not isinstance(connected_address, str) or EVM_ADDRESS.fullmatch(connected_address) is None:
                raise ValueError()
            expected["Vr-Connected-Address"] = connected_address
        cookie = headers.get("Cookie")
        validate_refresh_cookie(cookie, connected_address)
        expected["Cookie"] = cookie
    else:
        authenticated = not is_public_funding
        if "Cookie" in headers:
            cookie = headers["Cookie"]
            if not authenticated or not isinstance(cookie, str) or len(cookie) > 8201 or COOKIE.fullmatch(cookie) is None:
                raise ValueError()
            expected["Cookie"] = cookie
        elif authenticated:
            raise ValueError()
        if allow_context_headers:
            if is_order or "Origin" in headers:
                if headers.get("Origin") != ORIGIN:
                    raise ValueError()
                expected["Origin"] = ORIGIN
            if "Vr-Connected-Address" in headers:
                connected_address = headers["Vr-Connected-Address"]
                if not isinstance(connected_address, str) or EVM_ADDRESS.fullmatch(connected_address) is None:
                    raise ValueError()
                expected["Vr-Connected-Address"] = connected_address
    if headers != expected:
        raise ValueError()
    body = None
    if is_refresh:
        if value["body"] is not None:
            raise ValueError()
        body = b""
    elif method == "POST":
        submitted = value["body"]
        if is_order:
            body = json.dumps(market_order_body(submitted), separators=(",", ":")).encode("utf-8")
        else:
            if not isinstance(submitted, dict) or set(submitted) != {"instrument", "qty"}:
                raise ValueError()
            fixed = indicative_instrument(submitted["instrument"])
            qty = submitted["qty"]
            if not isinstance(qty, str) or QTY.fullmatch(qty) is None or re.search(r"[1-9]", qty) is None:
                raise ValueError()
            body = json.dumps({"instrument": fixed, "qty": qty}, separators=(",", ":")).encode("utf-8")
    elif value["body"] is not None:
        raise ValueError()
    return urllib.request.Request(value["url"], data=body, headers=expected, method=method)


def fetch_response(value):
    request = request_definition(value)
    opener = urllib.request.build_opener(NoRedirect())
    try:
        response = opener.open(request, timeout=8)
    except urllib.error.HTTPError as error:
        # Preserve status and selected headers for auth/challenge classification.
        # NoRedirect turns redirects into HTTPError; nothing follows Location.
        response = error
    with response:
        status = response.status
        if type(status) is not int or not 200 <= status <= 599:
            raise ValueError()
        body = response.read(MAX_BODY_BYTES + 1)
        if len(body) > MAX_BODY_BYTES:
            raise ValueError()
        headers = {}
        for name in RESPONSE_HEADERS:
            item = response.headers.get(name)
            if item is not None:
                if not isinstance(item, str) or len(item) > 1024 or any(ord(char) < 32 or ord(char) > 126 for char in item):
                    raise ValueError()
                headers[name] = item
        answer = {"status": status, "headers": headers, "body": base64.b64encode(body).decode("ascii")}
        if request.full_url == REFRESH_URL:
            raw_cookies = response.headers.get_all("Set-Cookie") or []
            kept = []
            for item in raw_cookies:
                if not isinstance(item, str) or len(item) < 1 or len(item) > 8500 or any(ord(char) < 32 or ord(char) > 126 for char in item):
                    continue
                if SET_COOKIE_ALLOWED.match(item) is not None:
                    kept.append(item)
                    if len(kept) >= 6:
                        break
            if kept:
                answer["set_cookies"] = kept
        return answer


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError()
        result[key] = value
    return result


def main():
    try:
        raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
        if len(raw) > MAX_INPUT_BYTES:
            raise ValueError()
        value = json.loads(raw, object_pairs_hook=unique_object)
        result = fetch_response(value)
        sys.stdout.write(json.dumps(result, ensure_ascii=True, separators=(",", ":")))
        return 0
    except (TimeoutError, socket.timeout):
        return 3
    except urllib.error.URLError as error:
        # urllib wraps connection timeouts in URLError, while reading a body can raise the socket timeout directly.
        return 3 if isinstance(error.reason, (TimeoutError, socket.timeout)) else 2
    except Exception:
        # Never print input, URLs, request headers, response bodies, or tracebacks.
        return 2


if __name__ == "__main__":
    sys.exit(main())
