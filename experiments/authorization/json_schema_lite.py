"""A small JSON Schema 2020-12 subset for the v1 record draft.

A fixture-local stand-in for a full validator: only the keywords the draft uses
are implemented, so the tests carry no third-party dependency, and unknown
keywords including the x- annotations are ignored.
"""

import re


TYPES = {
    "object": lambda value: isinstance(value, dict),
    "array": lambda value: isinstance(value, list),
    "string": lambda value: isinstance(value, str),
    "integer": lambda value: isinstance(value, int) and not isinstance(value, bool),
    "number": lambda value: isinstance(value, (int, float)) and not isinstance(value, bool),
    "boolean": lambda value: isinstance(value, bool),
    "null": lambda value: value is None,
}


def resolve(reference, root):
    """Resolve a local pointer of the form #/$defs/Name."""
    if not reference.startswith("#/"):
        raise ValueError(f"unsupported reference {reference}")
    target = root
    for token in reference[2:].split("/"):
        target = target[token]
    return target


def errors(instance, schema, root=None, path="$"):
    """Return every violation of the supported keywords, deepest last."""
    root = root if root is not None else schema
    if "$ref" in schema:
        return errors(instance, resolve(schema["$ref"], root), root, path)
    found = []
    declared = schema.get("type")
    if declared is not None:
        names = declared if isinstance(declared, list) else [declared]
        if not any(TYPES[name](instance) for name in names):
            return [f"{path}: expected {' or '.join(names)}"]
    if "const" in schema and instance != schema["const"]:
        found.append(f"{path}: expected constant {schema['const']!r}")
    if "enum" in schema and instance not in schema["enum"]:
        found.append(f"{path}: expected one of {schema['enum']!r}")
    if isinstance(instance, str):
        if len(instance) < schema.get("minLength", 0):
            found.append(f"{path}: shorter than {schema['minLength']} characters")
        if "maxLength" in schema and len(instance) > schema["maxLength"]:
            found.append(f"{path}: longer than {schema['maxLength']} characters")
        if "pattern" in schema and re.search(schema["pattern"], instance) is None:
            found.append(f"{path}: does not match {schema['pattern']}")
    if isinstance(instance, int) and not isinstance(instance, bool):
        if "minimum" in schema and instance < schema["minimum"]:
            found.append(f"{path}: below minimum {schema['minimum']}")
        if "maximum" in schema and instance > schema["maximum"]:
            found.append(f"{path}: above maximum {schema['maximum']}")
    if isinstance(instance, dict):
        for name in schema.get("required", []):
            if name not in instance:
                found.append(f"{path}: missing {name}")
        properties = schema.get("properties", {})
        for name, value in instance.items():
            if name in properties:
                found.extend(errors(value, properties[name], root, f"{path}.{name}"))
            elif schema.get("additionalProperties") is False:
                found.append(f"{path}.{name}: unexpected property")
    if isinstance(instance, list):
        if len(instance) < schema.get("minItems", 0):
            found.append(f"{path}: fewer than {schema['minItems']} items")
        if "items" in schema:
            for index, item in enumerate(instance):
                found.extend(errors(item, schema["items"], root, f"{path}[{index}]"))
    for clause in schema.get("allOf", []):
        found.extend(errors(instance, clause, root, path))
    if "anyOf" in schema:
        if not any(not errors(instance, clause, root, path) for clause in schema["anyOf"]):
            found.append(f"{path}: no anyOf branch matched")
    if "oneOf" in schema:
        matched = sum(not errors(instance, clause, root, path) for clause in schema["oneOf"])
        if matched != 1:
            found.append(f"{path}: expected exactly one oneOf branch, matched {matched}")
    if "not" in schema and not errors(instance, schema["not"], root, path):
        found.append(f"{path}: matched a forbidden schema")
    if "if" in schema:
        branch = "then" if not errors(instance, schema["if"], root, path) else "else"
        if branch in schema:
            found.extend(errors(instance, schema[branch], root, path))
    return found
