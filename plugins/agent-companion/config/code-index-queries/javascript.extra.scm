; Appended to the javascript grammar's tags.scm: member-call references and imports.
(call_expression function: (member_expression property: (property_identifier) @name)) @reference.call
(import_statement source: (string (string_fragment) @name)) @reference.import
(call_expression function: (identifier) @fn arguments: (arguments (string (string_fragment) @name)) (#eq? @fn "require")) @reference.import
