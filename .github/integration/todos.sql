-- The table the integration suite reads and writes (src/stack.integration.test.ts), applied
-- by .github/workflows/integration.yml with `baseveo db push`.
CREATE TABLE todos (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner uuid NOT NULL DEFAULT baseveo.user_id(),
    title text NOT NULL
);
ALTER TABLE todos ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON todos TO authenticated;
CREATE POLICY own_todos ON todos USING (owner = baseveo.user_id()) WITH CHECK (owner = baseveo.user_id());
