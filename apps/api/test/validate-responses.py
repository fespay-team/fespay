"""Validate real handler responses in memory against the adopted OpenAPI."""
import json
import pathlib
import sys

import yaml
from jsonschema import Draft202012Validator, FormatChecker

root = pathlib.Path(__file__).resolve().parents[3]
contract = yaml.safe_load((root / "docs/design/api/openapi.yaml").read_text())


def resolve(value):
    while "$ref" in value:
        target = contract
        for part in value["$ref"].removeprefix("#/").split("/"):
            target = target[part]
        value = target
    return value


rows = json.load(sys.stdin)
for index, row in enumerate(rows):
    operation = contract["paths"][row["path"]][row["method"].lower()]
    if "request_body" in row:
        request_schema = resolve(operation["requestBody"]["content"]["application/json"]["schema"])
        request_validator = Draft202012Validator(
            {**request_schema, "components": contract["components"]}, format_checker=FormatChecker()
        )
        request_errors = list(request_validator.iter_errors(row["request_body"]))
        if row.get("request_valid", True):
            assert not request_errors, (
                f'{row["method"]} {row["path"]} request: schema violation at '
                f'{[list(error.path) for error in request_errors]}'
            )
        else:
            assert request_errors, f'{row["method"]} {row["path"]} request: invalid body unexpectedly passed schema'
    response = resolve(operation["responses"][str(row["status"])])
    if row["status"] == 302:
        assert row["path"] == "/v1/auth/google/callback" and row["body"] is None
        schema = response["headers"]["Location"]["schema"]
        value = row["headers"]["location"]
    else:
        schema = response["content"]["application/json"]["schema"]
        value = row["body"]
    validator = Draft202012Validator({**schema, "components": contract["components"]}, format_checker=FormatChecker())
    errors = list(validator.iter_errors(value))
    assert not errors, f'{row["method"]} {row["path"]} {row["status"]}: schema violation at {[list(error.path) for error in errors]}'
    if "x-error-codes" in response:
        assert row["body"]["code"] in response["x-error-codes"], f"response {index}: undeclared error code"
    assert row["headers"]["cache-control"] == "no-store", f"response {index}: cache header"
    assert row["headers"]["x-fespay-contract-revision"] == "1", f"response {index}: revision"
    assert row["headers"]["x-fespay-min-write-revision"] == "1", f"response {index}: write revision"
print(f"Validated {len(rows)} real responses against OpenAPI")
