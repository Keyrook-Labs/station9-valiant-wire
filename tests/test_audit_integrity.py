"""SHA-256 tamper-evident audit seal verification for station9.audit/v1."""

from __future__ import annotations

import copy

from server.audit import seal_audit, verify_audit_integrity


def test_station9_audit_seal_detects_single_field_tamper():
    raw = {
        "schema": "station9.audit/v1",
        "generatedAt": "2026-12-30T14:00:00.000Z",
        "case": {"ref": "case-0123456789ab", "solved": True},
    }
    sealed = seal_audit(raw)
    assert sealed["integrity"]["algorithm"] == "SHA-256"
    assert len(sealed["integrity"]["canonicalSha256"]) == 64
    assert verify_audit_integrity(sealed) is True

    tampered = copy.deepcopy(sealed)
    tampered["case"]["solved"] = False
    assert verify_audit_integrity(tampered) is False
    assert verify_audit_integrity(raw) is False
