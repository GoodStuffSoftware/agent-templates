; Appended to the cpp grammar's tags.scm: includes and calls (the grammar's own tags have no references).
(preproc_include path: (_) @name) @reference.import
(call_expression function: (identifier) @name) @reference.call
(call_expression function: (field_expression field: (field_identifier) @name)) @reference.call
; Template calls: make<T>(), obj.tmpl<T>(), obj.template tmpl<T>(). A cast, static_cast<T>(x), parses the same way and is not a call.
(call_expression function: (template_function name: (identifier) @name (#not-match? @name "^(static|dynamic|const|reinterpret)_cast$"))) @reference.call
(call_expression function: (field_expression field: (template_method name: (field_identifier) @name))) @reference.call
(call_expression function: (field_expression field: (dependent_name (template_method name: (field_identifier) @name)))) @reference.call
; Qualified calls: Ns::fn(), Ns::tmpl<T>(), and A::B::fn() with up to four scopes (a query cannot repeat a level, so each depth is written out).
(call_expression function: (qualified_identifier name: [(identifier) @name (template_function name: (identifier) @name)])) @reference.call
(call_expression function: (qualified_identifier name: (qualified_identifier name: [(identifier) @name (template_function name: (identifier) @name)]))) @reference.call
(call_expression function: (qualified_identifier name: (qualified_identifier name: (qualified_identifier name: [(identifier) @name (template_function name: (identifier) @name)])))) @reference.call
(call_expression function: (qualified_identifier name: (qualified_identifier name: (qualified_identifier name: (qualified_identifier name: [(identifier) @name (template_function name: (identifier) @name)]))))) @reference.call
