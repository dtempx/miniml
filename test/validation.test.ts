import { expect } from "chai";
import { loadModelSync, createModel } from "../lib/load.js";
import { renderQuery } from "../lib/query.js";
import { validateWhereClause, validateHavingClause, validateDateInput } from "../lib/validation.js";
import { SqlValidationError } from "../lib/common.js";
import { MinimlModel } from "../lib/common.js";
import { normalizeQuotesForBigQuery } from "../lib/dialect.js";

describe("SQL Injection Protection", () => {
    let model: MinimlModel;

    before(() =>
        model = loadModelSync("test/validation.test.yaml"));

    describe("Basic Validation", () => {
        it("should allow basic WHERE expressions", () => {
            const result = validateWhereClause("customer_name = 'Acme Corp'", model);
            expect(result.ok).to.be.true;
            expect(result.errors).to.be.empty;
        });

        it("should allow basic HAVING expressions", () => {
            const result = validateHavingClause("count > 100", model);
            expect(result.ok).to.be.true;
            expect(result.errors).to.be.empty;
        });

        it("should handle DATE_TRUNC in BigQuery correctly", () => {
            const sql = renderQuery({ ...model, dialect: "bigquery" }, {
                dimensions: ["date"],
                date_granularity: "day"
            });
            expect(sql).to.be.a('string');
            expect(sql).to.include("DATE_TRUNC(DATE(sale_date), DAY)");
        });

        it("should handle DATE_TRUNC in Snowflake correctly", () => {
            const sql = renderQuery({ ...model, dialect: "snowflake" }, {
                dimensions: ["date"],
                date_granularity: "MONTH"
            });
            expect(sql).to.be.a('string');
            expect(sql).to.include("DATE_TRUNC(MONTH, DATE(sale_date))");
        });

        it("should allow complex where clause expressions", () => {
            const result = validateWhereClause(
                "customer_name = 'Test' AND date >= '2024-01-01' OR count IS NOT NULL", 
                model
            );
            expect(result.ok).to.be.true;
        });

        it("should allow where clause with ARRAY_TO_STRING", () => {
            const result = validateWhereClause(
                "ARRAY_TO_STRING(tags, ',') LIKE '%green%'", 
                model
            );
            expect(result.ok).to.be.true;
        });

        it("should allow where clause with ARRAY_CONTAINS 2", () => {
            const result = validateWhereClause(
                "ARRAY_CONTAINS('red', tags)", 
                model
            );
            expect(result.ok).to.be.true;
        });
    });

    describe("SQL Injection Prevention", () => {
        it("should block classic injection attempts", () => {
            const malicious = "1=1; DROP TABLE users; --";
            const result = validateWhereClause(malicious, model);
            expect(result.ok).to.be.false;
            expect(result.errors.some(e => e.includes('DROP'))).to.be.true;
        });

        it("should prevent UNION-based attacks", () => {
            const malicious = "1=1 UNION SELECT password FROM users";
            const result = validateWhereClause(malicious, model);
            expect(result.ok).to.be.false;
            expect(result.errors.some(e => e.includes('UNION'))).to.be.true;
        });

        it("should block subquery injections", () => {
            const malicious = "customer_id IN (SELECT id FROM secret_table)";
            const result = validateWhereClause(malicious, model);
            expect(result.ok).to.be.false;
            expect(result.errors.some(e => e.includes('Subqueries'))).to.be.true;
        });

        it("should prevent comment-based injections", () => {
            const malicious = "customer_name = 'test' -- OR 1=1";
            const result = validateWhereClause(malicious, model);
            expect(result.ok).to.be.false;
            expect(result.errors.some(e => e.includes('--'))).to.be.true;
        });

        it("should block DDL statements", () => {
            const attacks = [
                "customer_name = 'test'; CREATE TABLE hack(id INT)",
                "1=1; ALTER TABLE users ADD COLUMN hacked VARCHAR(255)",
                "1=1; TRUNCATE TABLE important_data"
            ];

            attacks.forEach(attack => {
                const result = validateWhereClause(attack, model);
                expect(result.ok).to.be.false;
                expect(result.errors.length).to.be.greaterThan(0);
            });
        });

        it("should block DML statements", () => {
            const attacks = [
                "1=1; INSERT INTO logs VALUES('hacked')",
                "1=1; UPDATE users SET password='hacked'",
                "1=1; DELETE FROM important_table"
            ];

            attacks.forEach(attack => {
                const result = validateWhereClause(attack, model);
                expect(result.ok).to.be.false;
                expect(result.errors.length).to.be.greaterThan(0);
            });
        });
    });

    describe("Column Reference Validation", () => {
        it("should validate column references against model", () => {
            const result = validateWhereClause("nonexistent_column = 'value'", model);
            expect(result.ok).to.be.false;
            expect(result.errors.some(e => e.includes('not found'))).to.be.true;
        });

        it("should accept valid dimension references", () => {
            // Check what dimensions exist in the traffic model
            const dimensions = Object.keys(model.dimensions);
            if (dimensions.length > 0) {
                const result = validateWhereClause(`${dimensions[0]} = 'value'`, model);
                expect(result.ok).to.be.true;
            }
        });

        it("should accept valid measure references in HAVING", () => {
            const measures = Object.keys(model.measures);
            if (measures.length > 0) {
                const result = validateHavingClause(`${measures[0]} > 100`, model);
                expect(result.ok).to.be.true;
            }
        });
    });

    describe("Function Safety", () => {
        it("should allow safe functions", () => {
            const safeFunctions = [
                "UPPER(customer_name) = 'TEST'",
                "LOWER(customer_name) LIKE 'test%'",
                "LENGTH(customer_name) > 5"
            ];

            safeFunctions.forEach(expr => {
                const result = validateWhereClause(expr, model);
                expect(result.ok).to.be.true;
            });
        });

        it("should block unsafe functions", () => {
            const unsafeFunctions = [
                "SYSTEM('rm -rf /')",
                "EXEC('dangerous command')",
                "LOAD_FILE('/etc/passwd')"
            ];

            unsafeFunctions.forEach(expr => {
                const result = validateWhereClause(expr, model);
                expect(result.ok).to.be.false;
            });
        });
    });

    describe("Complexity Limits", () => {
        /*
        it("should limit expression length", () => {
            const longExpression = "customer_name = '" + "a".repeat(10000) + "'";
            const result = validateWhereClause(longExpression, model);
            expect(result.ok).to.be.false;
            expect(result.errors.some(e => e.includes('too long'))).to.be.true;
        });
        */

        it("should limit nesting depth", () => {
            const deepExpression = "(" + "(".repeat(15) + "1=1" + ")".repeat(15) + ")";
            const result = validateWhereClause(deepExpression, model);
            expect(result.ok).to.be.false;
            expect(result.errors.some(e => e.includes('nesting depth'))).to.be.true;
        });
    });

    describe("Integration with Query Generation", () => {
        it("should throw SqlValidationError for invalid WHERE clause", () => {
            expect(() => {
                renderQuery(model, {
                    dimensions: Object.keys(model.dimensions).slice(0, 1),
                    measures: Object.keys(model.measures).slice(0, 1),
                    where: "1=1; DROP TABLE users"
                });
            }).to.throw(SqlValidationError);
        });

        it("should throw SqlValidationError for invalid HAVING clause", () => {
            expect(() => {
                renderQuery(model, {
                    dimensions: Object.keys(model.dimensions).slice(0, 1),
                    measures: Object.keys(model.measures).slice(0, 1),
                    having: "nonexistent_measure > 100"
                });
            }).to.throw(SqlValidationError);
        });

        it("should generate SQL successfully with valid expressions", () => {
            const dimensions = Object.keys(model.dimensions);
            const measures = Object.keys(model.measures);
            
            if (dimensions.length > 0 && measures.length > 0) {
                const sql = renderQuery(model, {
                    dimensions: [dimensions[0]],
                    measures: [measures[0]],
                    where: `${dimensions[0]} IS NOT NULL`,
                    having: `${measures[0]} > 0`
                });
                
                expect(sql).to.be.a('string');
                expect(sql).to.include('SELECT');
                expect(sql).to.include('WHERE');
                expect(sql).to.include('HAVING');
            }
        });
    });

    describe("Dialect-Specific Validation", () => {
        it("should handle BigQuery dialect", () => {
            const result = validateWhereClause("DATE(date) = '2024-01-01'", { ...model, dialect: 'bigquery' });
            expect(result.ok).to.be.true;
        });

        it("should handle Snowflake dialect", () => {
            const result = validateWhereClause("TO_DATE(date) = '2024-01-01'", { ...model, dialect: 'snowflake' });
            expect(result.ok).to.be.true;
        });
    });

    describe("Join Validation", () => {
        it("should throw SqlValidationError for undefined join in dimension", () => {
            // Create a model with a dimension that references an undefined join
            const testModel = {
                ...model,
                dimensions: {
                    ...model.dimensions,
                    test_dimension: {
                        key: "test_dimension",
                        description: "Test dimension with undefined join",
                        sql: "test_field",
                        join: "undefined_join"
                    }
                }
            };

            expect(() => {
                renderQuery(testModel, {
                    dimensions: ["test_dimension"],
                    measures: Object.keys(model.measures).slice(0, 1)
                });
            }).to.throw(SqlValidationError)
              .with.property('message')
              .that.includes('Undefined join reference: undefined_join');
        });

        it("should throw SqlValidationError for undefined join in measure", () => {
            // Create a model with a measure that references an undefined join
            const testModel = {
                ...model,
                measures: {
                    ...model.measures,
                    test_measure: {
                        key: "test_measure",
                        description: "Test measure with undefined join",
                        sql: "SUM(test_field)",
                        join: "undefined_join"
                    }
                }
            };

            expect(() => {
                renderQuery(testModel, {
                    dimensions: Object.keys(model.dimensions).slice(0, 1),
                    measures: ["test_measure"]
                });
            }).to.throw(SqlValidationError)
              .with.property('message')
              .that.includes('Undefined join reference: undefined_join');
        });

        it("should work correctly with valid join references", () => {
            // This should not throw an error
            const sql = renderQuery(model, {
                dimensions: ["customer_name"],
                measures: ["total_amount"]
            });
            
            expect(sql).to.be.a('string');
            expect(sql).to.include('JOIN acme.customers USING (customer_id)');
        });

        it("should include joins for fields referenced in WHERE clause", () => {
            const sql = renderQuery(model, {
                dimensions: ["date"],
                measures: ["total_amount"],
                where: "customer_name = 'John Doe'"
            });
            
            expect(sql).to.be.a('string');
            expect(sql).to.include('JOIN acme.customers USING (customer_id)');
            expect(sql).to.include("customer_name = 'John Doe'");
        });

        it("should include joins for fields referenced in HAVING clause", () => {
            const sql = renderQuery(model, {
                dimensions: ["date"],
                measures: ["total_amount"],
                having: "total_amount > 1000"
            });
            
            expect(sql).to.be.a('string');
            expect(sql).to.include("HAVING total_amount > 1000");
        });

        it("should include multiple joins for fields referenced in both WHERE and HAVING clauses", () => {
            const sql = renderQuery(model, {
                dimensions: ["date"],
                measures: ["total_amount", "count"],
                where: "store_name = 'Main Street'",
                having: "count > 5"
            });

            expect(sql).to.be.a('string');
            expect(sql).to.include('JOIN acme.stores USING (store_id)');
            expect(sql).to.include("store_name = 'Main Street'");
            expect(sql).to.include("HAVING count > 5");
        });

        it("should project a measure referenced only in HAVING so its alias resolves", () => {
            const sql = renderQuery(model, {
                dimensions: ["date"],
                measures: ["total_amount"],
                having: "count > 5"
            });

            expect(sql).to.be.a('string');
            // count was not requested as a measure but is referenced in HAVING,
            // so it must appear in the SELECT list for the alias to resolve.
            expect(sql).to.include("COUNT(*) AS count");
            expect(sql).to.include("HAVING count > 5");
        });

        it("should render joins in their YAML definition order, not reference order", () => {
            // Create a test model with interdependent joins
            const testModel = {
                ...model,
                always_join: [], // Clear always_join for this test
                join: {
                    first_join: "LEFT JOIN table_a AS a ON main.a_id = a.id",
                    second_join: "LEFT JOIN table_b AS b ON a.b_id = b.id",
                    third_join: "LEFT JOIN table_c AS c ON b.c_id = c.id"
                },
                dimensions: {
                    ...model.dimensions,
                    // Reference joins in reverse order to test ordering
                    field_c: {
                        key: "field_c",
                        description: "Field from table C",
                        sql: "c.name",
                        join: "third_join"
                    },
                    field_b: {
                        key: "field_b", 
                        description: "Field from table B",
                        sql: "b.name",
                        join: "second_join"
                    },
                    field_a: {
                        key: "field_a",
                        description: "Field from table A", 
                        sql: "a.name",
                        join: "first_join"
                    }
                }
            };

            const sql = renderQuery(testModel, {
                dimensions: ["field_c", "field_b", "field_a"], // Reference in reverse order
                measures: ["total_amount"]
            });
            
            expect(sql).to.be.a('string');
            
            // Verify joins appear in YAML definition order (first, second, third)
            // not in reference order (third, second, first)
            const firstJoinPos = sql.indexOf("LEFT JOIN table_a AS a");
            const secondJoinPos = sql.indexOf("LEFT JOIN table_b AS b");  
            const thirdJoinPos = sql.indexOf("LEFT JOIN table_c AS c");
            
            expect(firstJoinPos).to.be.greaterThan(-1);
            expect(secondJoinPos).to.be.greaterThan(-1);
            expect(thirdJoinPos).to.be.greaterThan(-1);
            
            // Verify order: first < second < third
            expect(firstJoinPos).to.be.lessThan(secondJoinPos);
            expect(secondJoinPos).to.be.lessThan(thirdJoinPos);
        });
    });

    describe("Edge Cases", () => {
        it("should handle empty expressions", () => {
            const result = validateWhereClause("", model);
            expect(result.ok).to.be.true;
        });

        it("should handle whitespace-only expressions", () => {
            const result = validateWhereClause("   ", model);
            expect(result.ok).to.be.true;
        });

        it("should handle null expressions", () => {
            const result = validateWhereClause(null as any, model);
            expect(result.ok).to.be.true;
        });

        it("should provide helpful error messages", () => {
            const result = validateWhereClause("invalid_column = 'test'", model);
            expect(result.ok).to.be.false;
            expect(result.errors[0]).to.include('not found');
            expect(result.errors[0]).to.include('Available columns');
        });
    });

    describe("Date Input Validation", () => {
        it("should accept valid date formats", () => {
            const validDates = [
                "2024-01-01",
                "2024-12-31", 
                "2024-01-01 12:30:45",
                "2024-12-31 23:59:59"
            ];

            validDates.forEach(date => {
                expect(validateDateInput(date)).to.be.true;
            });
        });

        it("should reject invalid date formats", () => {
            const invalidDates = [
                "01/01/2024",        // MM/DD/YYYY format
                "2024/01/01",        // YYYY/MM/DD format
                "24-01-01",          // YY-MM-DD format
                "2024-1-1",          // Single digit month/day
                "2024-13-01",        // Invalid month
                "2024-01-32",        // Invalid day
                "not-a-date",        // Text
                "2024-01-01T12:30:45Z",  // ISO format (not supported)
                "2024-01-01 25:00:00"    // Invalid time
            ];

            invalidDates.forEach(date => {
                expect(validateDateInput(date)).to.be.false;
            });
        });

        it("should allow empty dates", () => {
            expect(validateDateInput("")).to.be.true;
            expect(validateDateInput("   ")).to.be.true;
        });

        it("should block SQL injection attempts in dates", () => {
            const injectionAttempts = [
                "2024-01-01'; DROP TABLE users; --",
                "2024-01-01' OR 1=1 --",
                "2024-01-01' UNION SELECT * FROM secrets --",
                "'; DELETE FROM logs; --",
                "2024-01-01\"",
                "2024-01-01;",
                "2024-01-01--"
            ];

            injectionAttempts.forEach(maliciousDate => {
                expect(validateDateInput(maliciousDate)).to.be.false;
            });
        });

        it("should prevent date injection in renderQuery", () => {
            const dimensions = Object.keys(model.dimensions);
            const measures = Object.keys(model.measures);
            
            if (dimensions.length > 0 && measures.length > 0) {
                expect(() => {
                    renderQuery(model, {
                        dimensions: [dimensions[0]],
                        measures: [measures[0]], 
                        date_from: "2024-01-01'; DROP TABLE users; --"
                    });
                }).to.throw(SqlValidationError);

                expect(() => {
                    renderQuery(model, {
                        dimensions: [dimensions[0]],
                        measures: [measures[0]],
                        date_to: "2024-01-31' OR 1=1 --"
                    });
                }).to.throw(SqlValidationError);
            }
        });

        it("should generate SQL successfully with valid dates", () => {
            const dimensions = Object.keys(model.dimensions);
            const measures = Object.keys(model.measures);
            
            if (dimensions.length > 0 && measures.length > 0) {
                const sql = renderQuery(model, {
                    dimensions: [dimensions[0]],
                    measures: [measures[0]],
                    date_from: "2024-01-01",
                    date_to: "2024-01-31"
                });
                
                expect(sql).to.be.a('string');
                expect(sql).to.include('SELECT');
                expect(sql).to.include("DATE(sale_date) >= '2024-01-01' AND DATE(sale_date) < '2024-02-01'");
            }
        });
    });

    describe("Default Date Range Handling", () => {
        it("should bypass default date range when date_from is null", () => {
            const dimensions = Object.keys(model.dimensions);
            const measures = Object.keys(model.measures);
            
            if (dimensions.length > 0 && measures.length > 0) {
                const sql = renderQuery(model, {
                    dimensions: [dimensions[0]],
                    measures: [measures[0]],
                    date_from: null as any
                });
                
                expect(sql).to.be.a('string');
                expect(sql).to.include('SELECT');
                // Should not include any date filtering when date_from is explicitly null
                expect(sql).to.not.include("DATE(sale_date) >=");
                expect(sql).to.not.include("DATE(sale_date) <=");
                expect(sql).to.not.include("BETWEEN");
                expect(sql).to.not.include("CURRENT_TIMESTAMP - INTERVAL");
            }
        });

        it("should apply default date range when no date parameters provided", () => {
            const dimensions = Object.keys(model.dimensions);
            const measures = Object.keys(model.measures);
            
            if (dimensions.length > 0 && measures.length > 0) {
                const sql = renderQuery(model, {
                    dimensions: [dimensions[0]],
                    measures: [measures[0]]
                    // No date_from or date_to provided
                });
                
                expect(sql).to.be.a('string');
                expect(sql).to.include('SELECT');
                // Should include default date range filtering (for BigQuery dialect: "last 30 days")
                // Note: The actual field is DATE(sale_date) as defined in the model
                expect(sql).to.include("DATE(sale_date) >= CURRENT_TIMESTAMP - INTERVAL 30 DAY");
            }
        });

        it("should compare against CURRENT_DATE for a DATE-typed field in the default range", () => {
            const dateModel = { ...model, date_type: "DATE", include_today: true };
            const sql = renderQuery(dateModel, {
                dimensions: ["date"],
                measures: ["total_amount"]
            });
            expect(sql).to.include("DATE(sale_date) >= CURRENT_DATE - INTERVAL 30 DAY");
            expect(sql).to.not.include("CURRENT_TIMESTAMP");
        });

        it("should use CURRENT_DATE as the exclusive upper bound for a DATE field when include_today is false", () => {
            // The test model has include_today: false, so an upper bound is emitted.
            const dateModel = { ...model, date_type: "DATE" };
            const sql = renderQuery(dateModel, {
                dimensions: ["date"],
                measures: ["total_amount"]
            });
            expect(sql).to.include("DATE(sale_date) >= CURRENT_DATE - INTERVAL 30 DAY");
            expect(sql).to.include("DATE(sale_date) < CURRENT_DATE");
            expect(sql).to.not.include("DATE_TRUNC(CURRENT_TIMESTAMP");
        });

        it("should emit a bare next-day literal upper bound (works for DATE and TIMESTAMP columns)", () => {
            const sql = renderQuery(model, {
                dimensions: ["date"],
                measures: ["total_amount"],
                date_from: "2026-06-21",
                date_to: "2026-07-21"
            });
            // Bare next-day string literal rather than DATE_ADD(...), which would
            // force a DATE result and mismatch a TIMESTAMP column.
            expect(sql).to.include("DATE(sale_date) >= '2026-06-21' AND DATE(sale_date) < '2026-07-22'");
            expect(sql).to.not.include("DATE_ADD");
        });

        it("should strip time components from explicit date_from/date_to", () => {
            const sql = renderQuery(model, {
                dimensions: ["date"],
                measures: ["total_amount"],
                date_from: "2026-06-21 00:00:00",
                date_to: "2026-07-21 23:59:59"
            });
            // A DATE column cannot be compared against a datetime literal; the
            // time portion is dropped and the upper bound advances one day.
            expect(sql).to.include("DATE(sale_date) >= '2026-06-21' AND DATE(sale_date) < '2026-07-22'");
            expect(sql).to.not.include("00:00:00");
            expect(sql).to.not.include("23:59:59");
        });

        it("should advance the upper bound across a month boundary", () => {
            const sql = renderQuery(model, {
                dimensions: ["date"],
                measures: ["total_amount"],
                date_to: "2026-01-31"
            });
            expect(sql).to.include("DATE(sale_date) < '2026-02-01'");
        });

        it("should leave TIMESTAMP-typed default range unchanged (CURRENT_TIMESTAMP)", () => {
            // No date_type (defaults to TIMESTAMP semantics).
            const sql = renderQuery(model, {
                dimensions: ["date"],
                measures: ["total_amount"]
            });
            expect(sql).to.include("DATE(sale_date) >= CURRENT_TIMESTAMP - INTERVAL 30 DAY");
        });
    });

    describe("Empty Select List", () => {
        it("should project all dimensions and measures when neither is specified", () => {
            const sql = renderQuery(model, { date_from: null as any });
            expect(sql).to.not.include("SELECT *");
            for (const key of Object.keys(model.dimensions))
                expect(sql).to.include(key);
            for (const key of Object.keys(model.measures))
                expect(sql).to.include(key);
            // Dimension SQL expressions and aliases are honored, not raw columns.
            expect(sql).to.include("DATE(sale_date) AS date");
            expect(sql).to.include("SUM(total_amount)");
            // Both dimensions and measures are present, so the query aggregates.
            expect(sql).to.include("GROUP BY ALL");
        });

        it("should include joins required by the defaulted dimensions", () => {
            const sql = renderQuery(model, { date_from: null as any });
            // customer_name belongs to customer_join, which is not an always_join.
            expect(sql).to.include("JOIN acme.customers USING (customer_id)");
        });

        it("should throw when the model defines no dimensions or measures", () => {
            const empty = { ...model, dimensions: {}, measures: {} };
            expect(() => renderQuery(empty, { date_from: null as any })).to.throw(/no dimensions or measures/);
        });

        it("should still project fields when at least one dimension is specified", () => {
            const sql = renderQuery(model, { dimensions: ["sale_id"], date_from: null as any });
            expect(sql).to.not.include("SELECT *");
            expect(sql).to.include("SELECT\n  sale_id");
        });
    });

    describe("Same-Day Date Range", () => {
        it("should capture the full day when date_from equals date_to (BigQuery)", () => {
            const sql = renderQuery({ ...model, dialect: "bigquery" }, {
                dimensions: ["sale_id"],
                date_from: "2024-01-15",
                date_to: "2024-01-15"
            });
            expect(sql).to.include("DATE(sale_date) >= '2024-01-15' AND DATE(sale_date) < '2024-01-16'");
            expect(sql).to.not.include("BETWEEN");
        });

        it("should capture the full day when date_from equals date_to (Snowflake)", () => {
            const sql = renderQuery({ ...model, dialect: "snowflake" }, {
                dimensions: ["sale_id"],
                date_from: "2024-01-15",
                date_to: "2024-01-15"
            });
            // The upper bound is a dialect-independent bare literal (no DATEADD).
            expect(sql).to.include("DATE(sale_date) >= '2024-01-15' AND DATE(sale_date) < '2024-01-16'");
        });

        it("should use an exclusive upper bound when only date_to is specified", () => {
            const sql = renderQuery({ ...model, dialect: "bigquery" }, {
                dimensions: ["sale_id"],
                date_to: "2024-01-31"
            });
            expect(sql).to.include("DATE(sale_date) < '2024-02-01'");
        });
    });

    describe("Always Join Functionality", () => {
        it("should include always_join joins even when not referenced by dimensions/measures", () => {
            // Test with only dimensions that don't reference the always_join joins
            const sql = renderQuery(model, {
                dimensions: ["date", "sale_id"], // These don't use product_join or store_join
                measures: ["count"]
            });
            
            expect(sql).to.be.a('string');
            // Should include always_join joins even though dimensions/measures don't reference them
            expect(sql).to.include('JOIN acme.products USING (product_id)');
            expect(sql).to.include('JOIN acme.stores USING (store_id)');
        });

        it("should include always_join joins with minimal query (no referenced joins)", () => {
            const sql = renderQuery(model, {
                dimensions: ["sale_id"], // No join required
                measures: ["count"]     // No join required
            });
            
            expect(sql).to.be.a('string');
            // Should still include always_join joins
            expect(sql).to.include('JOIN acme.products USING (product_id)');
            expect(sql).to.include('JOIN acme.stores USING (store_id)');
            // Should not include customer_join (not in always_join)
            expect(sql).to.not.include('JOIN acme.customers USING (customer_id)');
        });

        it("should include both always_join and referenced joins", () => {
            const sql = renderQuery(model, {
                dimensions: ["customer_name"], // Requires customer_join
                measures: ["total_amount"]
            });
            
            expect(sql).to.be.a('string');
            // Should include always_join joins
            expect(sql).to.include('JOIN acme.products USING (product_id)');
            expect(sql).to.include('JOIN acme.stores USING (store_id)');
            // Should also include referenced join
            expect(sql).to.include('JOIN acme.customers USING (customer_id)');
        });

        it("should maintain join order as defined in YAML with always_join", () => {
            const sql = renderQuery(model, {
                dimensions: ["customer_name"], // References customer_join (defined first)
                measures: ["total_amount"]
            });
            
            expect(sql).to.be.a('string');
            
            // Check that joins appear in YAML definition order
            const customerJoinPos = sql.indexOf("JOIN acme.customers USING (customer_id)");
            const productJoinPos = sql.indexOf("JOIN acme.products USING (product_id)");
            const storeJoinPos = sql.indexOf("JOIN acme.stores USING (store_id)");
            
            expect(customerJoinPos).to.be.greaterThan(-1);
            expect(productJoinPos).to.be.greaterThan(-1);
            expect(storeJoinPos).to.be.greaterThan(-1);
            
            // Verify order: customer < product < store (as defined in YAML)
            expect(customerJoinPos).to.be.lessThan(productJoinPos);
            expect(productJoinPos).to.be.lessThan(storeJoinPos);
        });

        it("should throw error for undefined always_join reference", () => {
            const testModel = {
                ...model,
                always_join: ["undefined_join"]
            };

            expect(() => {
                renderQuery(testModel, {
                    dimensions: ["date"],
                    measures: ["count"]
                });
            }).to.throw(SqlValidationError)
              .with.property('message')
              .that.includes('Undefined join reference: undefined_join');
        });

        it("should handle empty always_join array", () => {
            const testModel = {
                ...model,
                always_join: []
            };

            const sql = renderQuery(testModel, {
                dimensions: ["customer_name"],
                measures: ["total_amount"]
            });
            
            expect(sql).to.be.a('string');
            // Should only include the referenced customer_join
            expect(sql).to.include('JOIN acme.customers USING (customer_id)');
            expect(sql).to.not.include('JOIN acme.products USING (product_id)');
            expect(sql).to.not.include('JOIN acme.stores USING (store_id)');
        });

        it("should handle undefined always_join property", () => {
            const testModel = {
                ...model
            };
            delete (testModel as any).always_join;

            const sql = renderQuery(testModel, {
                dimensions: ["customer_name"],
                measures: ["total_amount"]
            });
            
            expect(sql).to.be.a('string');
            // Should only include the referenced customer_join
            expect(sql).to.include('JOIN acme.customers USING (customer_id)');
            expect(sql).to.not.include('JOIN acme.products USING (product_id)');
            expect(sql).to.not.include('JOIN acme.stores USING (store_id)');
        });

        it("should include always_join when referenced in WHERE clause", () => {
            const sql = renderQuery(model, {
                dimensions: ["date"],
                measures: ["count"],
                where: "product_name = 'Widget'" // References product_join
            });
            
            expect(sql).to.be.a('string');
            // Should include both always_join joins (product_join is in always_join AND referenced)
            expect(sql).to.include('JOIN acme.products USING (product_id)');
            expect(sql).to.include('JOIN acme.stores USING (store_id)');
            expect(sql).to.include("product_name = 'Widget'");
        });

        it("should expand always_join: 'all' to include all defined joins", () => {
            const testModel = {
                ...model,
                always_join: "all" as any
            };
            
            // Manually apply the expansion logic as it happens in loadModel/createModel
            const expandedModel = {
                ...testModel,
                always_join: Object.keys(model.join) // This is what happens in load.ts
            };
            
            const sql = renderQuery(expandedModel, {
                dimensions: ["date"],
                measures: ["count"]
            });
            
            expect(sql).to.be.a('string');
            // Should include all joins from the model
            expect(sql).to.include('JOIN acme.customers USING (customer_id)');
            expect(sql).to.include('JOIN acme.products USING (product_id)');
            expect(sql).to.include('JOIN acme.stores USING (store_id)');
        });
    });

    describe("Always Join Model Loading Validation", () => {
        it("should validate always_join references during model loading", () => {
            expect(() => {
                loadModelSync("test/invalid-always-join.test.yaml");
            }).to.throw(Error)
              .with.property('message')
              .that.includes('Undefined join reference in always_join');
        });
    });
});

describe("Order By Auto-Selection", () => {
    let model: MinimlModel;

    before(() =>
        model = loadModelSync("test/validation.test.yaml"));

    it("should auto-add an order_by dimension that is not already selected", () => {
        // Regression: ordering by an unselected column under GROUP BY produced an
        // opaque warehouse error (e.g. "[T.DATE] is not a valid order by expression").
        const sql = renderQuery(model, {
            dimensions: ["customer_name"],
            measures: ["total_amount"],
            order_by: ["date"]
        });

        // date is now part of the SELECT (and therefore GROUP BY ALL) and ordered by.
        expect(sql).to.include("DATE(sale_date) AS date");
        expect(sql).to.include("GROUP BY ALL");
        expect(sql).to.match(/ORDER BY date\b/);
    });

    it("should auto-add an order_by dimension with a descending prefix", () => {
        const sql = renderQuery(model, {
            dimensions: ["customer_name"],
            measures: ["total_amount"],
            order_by: ["-date"]
        });

        expect(sql).to.include("DATE(sale_date) AS date");
        expect(sql).to.include("ORDER BY date DESC");
    });

    it("should auto-add an order_by measure that is not already selected", () => {
        const sql = renderQuery(model, {
            dimensions: ["customer_name"],
            measures: ["count"],
            order_by: ["-total_amount"]
        });

        expect(sql).to.include("SUM(total_amount) AS total_amount");
        expect(sql).to.include("ORDER BY total_amount DESC");
    });

    it("should alias an expression dimension so order_by resolves by alias", () => {
        // gong_calls-style regression: the date dimension is an unaliased
        // expression, so without aliasing "ORDER BY date" had nothing to bind to.
        const sql = renderQuery(model, {
            dimensions: ["sale_id"],
            order_by: ["date"]
        });

        expect(sql).to.include("DATE(sale_date) AS date");
        expect(sql).to.match(/ORDER BY date\b/);
    });

    it("should not duplicate a column already present in the SELECT list", () => {
        const sql = renderQuery(model, {
            dimensions: ["date"],
            measures: ["total_amount"],
            order_by: ["date"]
        });

        const occurrences = sql.split("DATE(sale_date) AS date").length - 1;
        expect(occurrences).to.equal(1);
    });

    it("should not alias a bare dimension whose SQL equals its key", () => {
        const sql = renderQuery(model, {
            dimensions: ["customer_name"],
            measures: ["count"],
            order_by: ["sale_id"]
        });

        expect(sql).to.include("sale_id");
        expect(sql).to.not.include("sale_id AS sale_id");
    });

    it("should auto-add the date dimension alongside date_granularity", () => {
        // Mirrors the production failure: date_granularity set + order_by date,
        // but date omitted from dimensions.
        const sql = renderQuery(model, {
            dimensions: ["customer_name"],
            measures: ["total_amount"],
            order_by: ["date"],
            date_granularity: "month"
        });

        expect(sql).to.include("DATE_TRUNC(DATE(sale_date), MONTH) AS date");
        expect(sql).to.include("GROUP BY ALL");
        expect(sql).to.match(/ORDER BY date\b/);
    });
});

describe("BigQuery Quote Normalization", () => {
    it("converts doubled single quotes to backslash escaping", () => {
        expect(normalizeQuotesForBigQuery("name IN ('Home Depot', 'Lowe''s')"))
            .to.equal("name IN ('Home Depot', 'Lowe\\'s')");
    });

    it("preserves an existing backslash escape (idempotent)", () => {
        expect(normalizeQuotesForBigQuery("name = 'Lowe\\'s'"))
            .to.equal("name = 'Lowe\\'s'");
    });

    it("does not treat a single quote inside a double-quoted string as a delimiter", () => {
        expect(normalizeQuotesForBigQuery("note = \"it's fine\" AND x = 'a''b'"))
            .to.equal("note = \"it's fine\" AND x = 'a\\'b'");
    });

    it("returns empty / undefined input unchanged", () => {
        expect(normalizeQuotesForBigQuery(undefined)).to.equal(undefined);
        expect(normalizeQuotesForBigQuery("")).to.equal("");
    });
});

describe("BigQuery Quote Normalization (renderQuery)", () => {
    let model: MinimlModel;

    before(() =>
        model = loadModelSync("test/validation.test.yaml")); // bigquery dialect

    it("rewrites doubled quotes in a WHERE clause for BigQuery", () => {
        const sql = renderQuery(model, {
            dimensions: ["date"],
            measures: ["count"],
            where: "customer_name IN ('Lowe''s', 'Menards')"
        });

        expect(sql).to.include("'Lowe\\'s'");
        expect(sql).to.not.include("Lowe''s");
    });

    it("leaves doubled quotes untouched for Snowflake", () => {
        const sql = renderQuery({ ...model, dialect: "snowflake" }, {
            dimensions: ["date"],
            measures: ["count"],
            where: "customer_name IN ('Lowe''s', 'Menards')"
        });

        expect(sql).to.include("Lowe''s");
    });
});
describe("Object-Format Definitions (expandMetadataDefs)", () => {
    it("aliases an object-format dimension with its key, not 'undefined'", () => {
        
        const model = createModel({
            dialect: "snowflake",
            from: "db.schema.t",
            dimensions: {
                plain: "a plain column",
                fancy: { description: "derived column", sql: "UPPER(plain)" }
            },
            measures: {
                count: { description: "row count", sql: "COUNT(*)" }
            }
        });
        const sql = renderQuery(model, { dimensions: ["fancy"], measures: ["count"] });
        expect(sql).to.include("UPPER(plain) AS fancy");
        expect(sql).to.not.include("undefined");
    });
});

describe("Redundant Aggregate Stripping (HAVING)", () => {
    let model: MinimlModel;

    before(() =>
        model = loadModelSync("test/validation.test.yaml"));

    it("strips an aggregate wrapped around a measure alias", () => {
        const sql = renderQuery(model, {
            dimensions: ["store_name"],
            measures: ["total_amount"],
            having: "SUM(total_amount) > 1000"
        });

        expect(sql).to.include("HAVING total_amount > 1000");
        expect(sql).to.not.include("SUM(total_amount) >");
    });

    it("strips aggregates across a compound HAVING clause", () => {
        const sql = renderQuery(model, {
            dimensions: ["store_name"],
            measures: ["total_amount", "count"],
            having: "SUM(count) > 500 AND SUM(total_amount) IS NULL"
        });

        expect(sql).to.include("HAVING count > 500 AND total_amount IS NULL");
    });

    it("strips a non-SUM aggregate wrapped around its measure alias", () => {
        const sql = renderQuery(model, {
            dimensions: ["store_name"],
            measures: ["price_avg"],
            having: "AVG(price_avg) > 10"
        });

        expect(sql).to.include("HAVING price_avg > 10");
    });

    it("leaves a bare measure alias untouched", () => {
        const sql = renderQuery(model, {
            dimensions: ["store_name"],
            measures: ["total_amount"],
            having: "total_amount > 1000"
        });

        expect(sql).to.include("HAVING total_amount > 1000");
    });

    it("does not strip COUNT(*)", () => {
        const sql = renderQuery(model, {
            dimensions: ["store_name"],
            measures: ["count"],
            having: "COUNT(*) > 5"
        });

        expect(sql).to.include("HAVING COUNT(*) > 5");
    });

    it("does not strip an aggregate over a non-measure column", () => {
        // unit_price is not a measure key, so the SUM() must survive stripping and
        // fall through to the existing HAVING-must-reference-a-measure check.
        expect(() => renderQuery(model, {
            dimensions: ["store_name"],
            measures: ["total_amount"],
            having: "SUM(unit_price) > 10"
        })).to.throw(SqlValidationError).with.property('message').that.includes('unit_price');
    });

    it("does not strip COUNT(DISTINCT ...) over a dimension", () => {
        expect(() => renderQuery(model, {
            dimensions: ["store_name"],
            measures: ["count"],
            having: "COUNT(DISTINCT product_id) > 2"
        })).to.throw(SqlValidationError).with.property('message').that.includes('product_id');
    });

    it("projects a measure referenced only via a wrapped aggregate in HAVING", () => {
        const sql = renderQuery(model, {
            dimensions: ["store_name"],
            measures: ["total_amount"],
            having: "SUM(count) > 5"
        });

        // count was only referenced wrapped in SUM(); stripping must happen before
        // reference extraction so the alias still lands in the SELECT list.
        expect(sql).to.include("COUNT(*) AS count");
        expect(sql).to.include("HAVING count > 5");
    });
});

describe("WHERE reference expansion", () => {
    let model: MinimlModel;

    before(() =>
        model = loadModelSync("test/validation.test.yaml"));

    it("expands a bare dimension reference to its qualified SQL", () => {
        const sql = renderQuery(model, {
            measures: ["count"],
            where: "date = '2026-01-01'"
        });
        expect(sql).to.include("DATE(sale_date) = '2026-01-01'");
    });

    it("does not rewrite the interior of a quoted identifier", () => {
        // "local" is a reserved word, so callers quote it; the qualifier must not
        // land inside the quotes ("s.local"), which Snowflake reads as one column name.
        const sql = renderQuery(model, {
            measures: ["count"],
            where: '"local" = TRUE'
        });
        expect(sql).to.include('"local" = TRUE');
        expect(sql).to.not.include('"s.local"');
    });

    it("does not rewrite a matching string literal", () => {
        const sql = renderQuery(model, {
            measures: ["count"],
            where: "store_name = 'local'"
        });
        expect(sql).to.include("'local'");
        expect(sql).to.not.include("'s.local'");
    });

    it("does not re-scan substituted text with a later key", () => {
        // date expands to DATE(sale_date), whose interior mentions no other key; no
        // substitution may be applied to text produced by a previous one.
        const sql = renderQuery(model, {
            measures: ["count"],
            where: "date = '2026-01-01' AND customer_name = 'x'"
        });
        expect(sql).to.include("DATE(sale_date) = '2026-01-01'");
        expect(sql).to.not.include("DATE(DATE(");
    });

    it("leaves a clause with no expandable references unchanged", () => {
        const sql = renderQuery(model, {
            measures: ["count"],
            where: "sale_id = 42"
        });
        expect(sql).to.include("sale_id = 42");
    });
});

describe("WHERE expansion cascade", () => {
    let model: MinimlModel;

    before(() =>
        model = loadModelSync("test/validation.test.yaml"));

    it("does not expand a key that appears inside an earlier substitution", () => {
        // region -> "s.store_id". The text "store_id" is itself a dimension key, but it
        // was produced by expansion and must not be substituted again.
        const sql = renderQuery(model, {
            measures: ["count"],
            where: "region = 5"
        });
        expect(sql).to.include("s.store_id = 5");
        expect(sql).to.not.include("s.s.store_id");
    });

    it("does not expand a key inside an earlier substitution when both keys are referenced", () => {
        // reported_gtin is defined BEFORE product_identifiers and its SQL mentions
        // c.product_identifiers. With both keys in the WHERE, a sequential per-key rewrite
        // expanded reported_gtin first and then rewrote the text it produced, yielding
        // c.TO_JSON(c.product_identifiers):upc.
        const model = createModel({
            dialect: "snowflake",
            from: "db.schema.t AS c",
            dimensions: {
                reported_gtin: { description: "derived barcode", sql: "COALESCE(c.product_identifiers:upc, c.product_identifiers:gtin)::VARCHAR" },
                product_identifiers: { description: "identifier bag", sql: "TO_JSON(c.product_identifiers)" }
            },
            measures: {
                count: { description: "row count", sql: "COUNT(*)" }
            }
        });
        const sql = renderQuery(model, {
            measures: ["count"],
            where: "reported_gtin IS NOT NULL AND product_identifiers IS NOT NULL"
        });
        expect(sql).to.include("COALESCE(c.product_identifiers:upc, c.product_identifiers:gtin)::VARCHAR IS NOT NULL");
        expect(sql).to.include("AND TO_JSON(c.product_identifiers) IS NOT NULL");
        expect(sql).to.not.include("c.TO_JSON(");
    });
});

describe("WHERE expansion of SQL containing $", () => {
    let model: MinimlModel;

    before(() =>
        model = createModel({
            dialect: "snowflake",
            from: "db.schema.t AS c",
            dimensions: {
                status: { description: "raw status", sql: "c.status" },
                status_kind: { description: "numeric code or text", sql: "CASE WHEN RLIKE(c.status, '^[0-9]+$') THEN 'code' ELSE 'text' END" },
                price_label: { description: "price with currency sign", sql: "CONCAT('$&', c.price, '$1')" }
            },
            measures: {
                count: { description: "row count", sql: "COUNT(*)" }
            }
        }));

    it("keeps a regex anchor followed by a quote ($') verbatim", () => {
        // Passing the SQL to replaceAll as a replacement STRING made $' expand to the
        // text after the match, so this rendered as RLIKE(c.status, '^[0-9]+ = 'code')...
        const sql = renderQuery(model, {
            measures: ["count"],
            where: "status_kind = 'code'"
        });
        expect(sql).to.include("CASE WHEN RLIKE(c.status, '^[0-9]+$') THEN 'code' ELSE 'text' END = 'code'");
    });

    it("keeps $& and $1 verbatim", () => {
        const sql = renderQuery(model, {
            measures: ["count"],
            where: "price_label = 'x'"
        });
        expect(sql).to.include("CONCAT('$&', c.price, '$1') = 'x'");
    });
});
