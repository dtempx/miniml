- [ ] date-granularity not applied as exoected if date-field is specified as "date" when date_field is something else (see tmp/date-granularity-problem.md)

- [ ] Category level for models for 3-stage breakdowns

- [ ] Implement tags scheme that limits metadata rendering and model access

- [ ] Specifying order_by with a date field that has an underlying expression and that is not in the select list will cause a SQL error, fix is to expand the underlying expression in the order_by clause in this case

- [x] Specifying a date_field that is not of type TIMESTAMP will cause errors when SQL is generated from the following call tree:
    - appendDefaultDateRange [query.ts]
    - constructDateRangeExpression [dialect.ts]
    - constructCurrentTimeOffsetExpression [dialect.ts] 
    - generates an expression like `date >= CURRENT_TIMESTAMP - INTERVAL 1 DAY` which fails when `date` is not of type TIMESTAMP
    - Consider adding an additional miniml field named `date_type` so type can be specified as either TIMESTAMP or DATE and generates CURRENT_TIMESTAMP or CURRENT_DATE appropriately
    - FIXED: added `date_type` (DATE|TIMESTAMP, default TIMESTAMP). Default-range path now emits CURRENT_DATE vs CURRENT_TIMESTAMP and a DATE-appropriate upper bound accordingly. Separately, the explicit date_from/date_to upper bound was changed from `DATE_ADD('<lit>', INTERVAL 1 DAY)` (which forces a DATE result and mismatched TIMESTAMP columns) to a bare next-day string literal that coerces to either type; the lower bound now also strips any time component so a DATE column never sees a datetime literal.

- [ ] Consider refactoring dialect.ts to break each dialect into a seperate module file (one file for bigquery, one file for snowflake, etc.)

- [ ] Split validation.test into the following
    - generic.test ARRAY_TO_STRING(colors, ', ')
    - bigquery.test 'red' IN UNNEST(colors)
    - snowflake-test ARRAY_CONTAINS('red'::VARIANT, colors)

- [ ] Consider a new feature to join between models


- [x] If no dimensions or measures are specified, then generate a SELECT with all dimensions and measures
- [x] When `date_from` and `date_to` are the same no rows are returned which is a common scenario
- [x] Add MAX_EXPRESSION_LENGTH 10X
- [x] Support function calls in where clause like ARRAY_CONTAINS('At Risk'::VARIANT, trackers) = TRUE
- [x] refactor expandWhereReferences to use AST instead of regexp's
- [x] validate default_date_range parameter
- [x] validate date_field parameter
- [x] validate that all sql inputs end with "as <name>", a lot of assumptions this is the case
- [x] validate dialect is only bigquery or snowflake
- [x] check that alias matches the key name (is this a problem?)
- [x] add params to inputs
- [x] allow formulas in dimensions like `CONCAT(first_name, ' ', last_name) AS person_name`
- [x] also allow jinja expansion like `CONCAT(retailer_url, '{{product_path}}') AS page_url`
- [x] tests to verify important notes are appended to info field

- [x] HAVING on a ratio-of-aggregates measure (e.g. `SAFE_DIVIDE(SUM(a), SUM(b))`) failed with "Aggregations of aggregations are not allowed" because HAVING re-expanded the measure SQL. Fixed by referencing the measure alias in HAVING instead (matching ORDER BY), and auto-projecting any HAVING-referenced measure that was not explicitly selected so its alias resolves.

- [x] automatically unwrap aggregate functions if specified in a HAVING

    - HAVING with an aggregate wrapped around a measure alias (e.g. `SUM(total_click_count) > 500`) failed with "Aggregate functions cannot be nested" because the alias already resolves to its own aggregate SQL, yielding SUM(SUM(click_count)). Callers write this form frequently since it is what plain SQL requires, and the tool-schema warning against it was not enough on its own. FIXED: added `stripRedundantAggregates` [validation.ts], called from renderQuery [query.ts] before reference extraction and validation — ordering matters, since the wrapper would otherwise trip the safe-function whitelist in validateAstSafety, and a measure referenced only inside a wrapper would never be projected into the SELECT list. Only strips SUM/COUNT/AVG/MIN/MAX wrapped around a bare column that is a measure key; `COUNT(*)`, `COUNT(DISTINCT x)`, and aggregates over non-measure columns are left untouched (the latter still fall through to the existing HAVING-must-reference-a-measure check).

- [x] expandWhereReferences [query.ts] corrupted WHERE clauses in three ways, all from substituting each dimension key with `new RegExp("\\b" + key + "\\b", "g")` in a loop over the dictionary. (1) Quoted identifiers: `"` is a non-word character, so `\b` matched the key *inside* the quotes and `"local"` became `"w.local"`, burying the table qualifier in the identifier — Snowflake then read it as one column name and failed with `invalid identifier '"w.local"'`. (2) String literals: `store_name = 'local'` became `store_name = 'w.local'`, silently returning wrong rows instead of erroring — the most dangerous of the three, and invisible in error logs for exactly that reason. It fires on any WHERE comparing a column to a value that happens to match a dimension name, not just on reserved words. (3) Cascading substitution: each replacement was written back into the string the next key scanned, so a dimension expanding to `s.name` became `s.w.name` when a `name` key also existed. FIXED: rewrote as a single pass over one alternation regex matching quoted identifiers, string literals, and bare keys; quoted matches are absent from the replacement map so they pass through verbatim, and because the whole clause is rewritten in one `replaceAll` no substituted text is ever re-scanned. Keys are escaped (`escapeRegExp`) before interpolation. Note this function is still regex-based despite the "refactor expandWhereReferences to use AST" item above being checked off — an AST rewrite would make the quoting cases structural rather than lexical and is still worth doing.

- [x] expandWhereReferences [query.ts] also mangled dimension SQL containing `$`. The old loop passed the expansion to `replaceAll` as a replacement STRING, so JavaScript's replacement patterns fired: `$'` (text after the match), `$&` (the match itself), `$1`. A Snowflake dimension `CASE WHEN RLIKE(c.status, '^[0-9]+$') THEN ...` filtered with `status_group <> 'reversed'` rendered as `RLIKE(c.status, '^[0-9]+ <> 'reversed')) ...`, and `CONCAT('$&', ...)` silently became `CONCAT('price_label', ...)` with no SQL error. Found in the wild in the pricespider models repo (internal/affiliate_sales/affiliate_sales_consolidated.yaml), along with a real instance of cascade (3) above, where `reported_gtin` (defined before `product_identifiers`, SQL mentions `c.product_identifiers`) rendered as `c.TO_JSON(c.product_identifiers):upc` when both keys were in the WHERE. FIXED by the single-pass rewrite above, since it passes a replacer function (`match => replacements.get(match) ?? match`), whose return value is inserted literally. Added regression tests "WHERE expansion of SQL containing $" (`$'`, `$&`, `$1`) and a two-key cascade test. The existing "WHERE expansion cascade" test references only one key, so it passes on the old code too and did not guard (3). Verified the new tests' cases render broken on 1.0.20 and correct on HEAD. Note `check` (and any render without a WHERE) cannot surface either bug, since expansion only runs on WHERE clauses.

- [ ] Publish 1.0.21 to npm. npm still serves 1.0.20, which has the WHERE expansion bugs above, and consumers (pricespider models repo, bigdata MCP server) will not pick up the fixes until it is published and their lockfiles are bumped.

- [ ] Add optional model-level `timezone` field
    - (IANA name, no default — miniml must not assume a timezone) so the default date range resolves "today" in the model's timezone instead of the warehouse default; BigQuery `CURRENT_DATE` is UTC, so e.g. a `last 1 days` Pacific-day model returns zero rows between 5pm and midnight PT. Stage 2 extends the same field to `date_granularity` truncation and explicit date_from/date_to literal coercion for TIMESTAMP-typed date fields so filtering and grouping agree. Full design: [.plan/timezone-support.md](.plan/timezone-support.md)
