; Appended to the cpp grammar's tags.scm: includes and calls (the grammar's own tags have no references).
(preproc_include path: (_) @name) @reference.import
(call_expression function: (identifier) @name) @reference.call
(call_expression function: (field_expression field: (field_identifier) @name)) @reference.call
