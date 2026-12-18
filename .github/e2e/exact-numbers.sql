-- Exact numbers for the compiled client of .github/e2e/consumer: numeric and bigint values,
-- at the bigint extremes, next to an integer column that stays a JSON number.
CREATE TABLE payments (
    id bigint PRIMARY KEY,
    owner uuid NOT NULL DEFAULT baseveo.user_id(),
    amount numeric(14,2),
    quantity integer NOT NULL,
    splits numeric[]
);
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON payments TO authenticated;
CREATE POLICY own_payments ON payments USING (owner = baseveo.user_id()) WITH CHECK (owner = baseveo.user_id());
ALTER PUBLICATION baseveo_realtime ADD TABLE public.payments;
CREATE FUNCTION double_amount(amount numeric) RETURNS numeric LANGUAGE sql IMMUTABLE AS 'SELECT amount * 2';
GRANT EXECUTE ON FUNCTION double_amount(numeric) TO authenticated;
