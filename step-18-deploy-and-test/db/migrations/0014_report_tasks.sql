-- Step 14: a report is now also an MCP task.
--
-- * It covers any run of months, not only one calendar year.
-- * A report longer than a year first waits for the user's yes ('confirming').
-- * It can be cancelled.
-- * It counts the orders it has read, to show progress.
ALTER TABLE reports
  ADD COLUMN first_month     date,
  ADD COLUMN last_month      date,
  ADD COLUMN orders_expected integer NOT NULL DEFAULT 0,
  ADD COLUMN orders_read     integer NOT NULL DEFAULT 0;

-- Fills in the months of the reports we already have. Changing a column's "type" like this reaches
-- every row, also where row-level security would hide rows from an UPDATE.
ALTER TABLE reports
  ALTER COLUMN first_month TYPE date USING make_date(year, 1, 1),
  ALTER COLUMN last_month  TYPE date USING make_date(year, 12, 1);

ALTER TABLE reports
  ALTER COLUMN first_month SET NOT NULL,
  ALTER COLUMN last_month  SET NOT NULL,
  DROP COLUMN year,
  ADD CHECK (extract(day FROM first_month) = 1 AND extract(day FROM last_month) = 1 AND first_month <= last_month),
  DROP CONSTRAINT reports_status_check,
  -- confirming  waits for the user's yes, before it starts
  -- cancelled   stopped by the user, or never confirmed
  ADD CONSTRAINT reports_status_check CHECK (status IN ('confirming', 'running', 'waiting', 'published', 'refused', 'expired', 'failed', 'cancelled'));
