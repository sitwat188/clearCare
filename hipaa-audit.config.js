/**
 * HIPAA Audit — Configuration
 * ============================
 * The audit script looks for hipaa-audit.config.js (with two p's).
 * Paths are relative to this file's directory (project root).
 */

const path = require("path");

module.exports = {
  paths: {
    source: "./backend/src",
    migrations: "./backend/prisma/migrations",
    /** Directory to scan for entity/schema files (script uses readdir; use prisma dir for schema.prisma) */
    entities: "./backend/prisma",
    sourceExtensions: [".ts", ".js"],
    /** Include .sql so Prisma migration files are scanned for RLS */
    migrationExtensions: [".ts", ".js", ".sql"],
    entityExtensions: [".ts", ".prisma"],
  },

  rls: {
    enabled: true,
    requiredTables: [
      "users",
      "patients",
      "user_history",
      "audit_logs",
      "care_instructions",
    ],
  },

  exclude: {
    dirs: ["node_modules", "__mocks__", ".git"],
    filePatterns: ["\\.spec\\.ts$", "\\.test\\.ts$", "\\.bak$"],
    phiLogPathSegments: ["test", "verification", "__mocks__"],
    secretPathSegments: ["__mocks__", path.join("test", "mocks")],
    encryptionEntityFiles: [
      "ai-audit-log.entity.ts",
      "audit-log.entity.ts",
      "shared-content.entity.ts",
      "system-configuration.entity.ts",
      "system-process.entity.ts",
    ],
  },

  phiIdentifiers: [
    "email", "ssn", "social_security_number", "medical_record_number", "mrn",
    "dob", "date_of_birth", "birth_date", "address", "phone", "street", "city",
    "state", "zip", "postal_code", "credit_card", "creditcard", "account_number",
  ],

  logPatterns: [
    "console\\.log",
    "this\\.logger\\.(log|debug|warn|error|verbose)",
    "logger\\.(log|debug|warn|error|verbose)",
  ],

  redactionFunctionNames: [
    "redactPHIFromObject",
    "createSafeLogObject",
    "redactPHIFromString",
  ],
  auditServicePathSegments: ["audit.service"],

  checks: {
    rls: true,
    phiInLogs: true,
    secrets: true,
    bypassRls: true,
    auditPayloadPhi: true,
    encryptionOnEntities: true,
  },

  projectName: "ClearCare+",
};
