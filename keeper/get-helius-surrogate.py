"""Print a fresh Helius surrogate for the local keeper.

Fetches the surrogate for custom.helius from authd and prints it on one
line. The surrogate is a reference, not the real key; Sentinel swaps it
for the real key on approved outbound requests. Prints nothing and exits
1 on failure, so the keeper falls back to its file key.
"""
import sys

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import dynamic_credential_entry

try:
    entry = dynamic_credential_entry("custom.helius")
    surrogate = str(entry.get("surrogate", "")).strip()
    if not surrogate.startswith("hsurr:"):
        raise SystemExit(1)
    print(surrogate)
except Exception:
    raise SystemExit(1)
