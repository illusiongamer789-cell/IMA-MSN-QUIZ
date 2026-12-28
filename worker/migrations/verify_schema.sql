-- ============================================================================
-- IMA-MSN QUIZ PLATFORM — NON-DESTRUCTIVE D1 SCHEMA VERIFICATION
-- Verifies required tables and composite indexes exist after migration.
-- ============================================================================

SELECT type, name, tbl_name
FROM sqlite_master
WHERE type IN ('table', 'index')
  AND name NOT LIKE 'sqlite_%'
  AND name NOT LIKE 'd1_%'
ORDER BY type ASC, tbl_name ASC, name ASC;
