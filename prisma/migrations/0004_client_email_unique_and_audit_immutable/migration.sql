-- Scope Client.contactEmail uniqueness per tenant instead of globally.
DROP INDEX IF EXISTS "Client_contactEmail_key";
CREATE UNIQUE INDEX "Client_tenantId_contactEmail_key" ON "Client"("tenantId", "contactEmail");

-- Enforce AuditLog immutability at the database level for the runtime role.
REVOKE UPDATE, DELETE ON TABLE "AuditLog" FROM gavel_app;
