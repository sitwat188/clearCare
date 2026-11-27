/**
 * HIPAA Audit — Example configuration
 * ====================================
 *
 * QUICK START
 * -----------
 * 1. Copy this file to hipaa-audit.config.js (in your project root).
 * 2. Set paths.source, paths.migrations, paths.entities to match your repo.
 * 3. Set rls.requiredTables to your PHI table names (or [] to only check "some RLS exists").
 * 4. Run: node path/to/hipaa-audit-generic.js
 *
 * CONFIG LOAD ORDER (hipaa-audit-generic.js)
 * ------------------------------------------
 * 1. HIPAA_AUDIT_CONFIG env var (path to config file), or
 * 2. ./hipaa-audit.config.js, or
 * 3. ./hipaa-audit.config.json, or
 * 4. Built-in defaults (Nest/Node style).
 *
 * Paths in this file are relative to the directory containing the config file
 * (or process.cwd() if no file is found). You can use path.join() for cross-platform paths.
 */

const path = require("path");

module.exports = {
  // ---------------------------------------------------------------------------
  // Paths — where to scan (relative to config file dir or cwd)
  // ---------------------------------------------------------------------------
  paths: {
    /** Source directory(ies) to scan for PHI in logs, secrets, audit payloads, bypass_rls */
    source: "./backend/src",
    /** Migrations directory for RLS checks. Set to null to skip all RLS checks. */
    migrations: "./backend/prisma/migrations",
    /** Entity/model directory for encryption-at-rest check. Set to null to skip. */
    entities: "./backend/prisma/schema.prisma",
    /** File extensions to include when scanning source (default: [".ts", ".js"]) */
    sourceExtensions: [".ts", ".js"],
    /** Extensions for migration files — include .sql for Prisma migrations */
    migrationExtensions: [".ts", ".js", ".sql"],
    /** Extensions for entity files (default: [".ts"]) */
    entityExtensions: [".ts"],
  },

  // ---------------------------------------------------------------------------
  // RLS (Row-Level Security) — only for Postgres apps using RLS
  // ---------------------------------------------------------------------------
  rls: {
    /** If false, RLS checks are skipped even when paths.migrations is set */
    enabled: true,
    /**
     * Tables that must have "ENABLE ROW LEVEL SECURITY" in migrations.
     * Leave [] to only verify that at least one migration contains RLS (no table list).
     */
    requiredTables: [
      "users",
      "patients",
      "user_history",
      "audit_logs",
      "care_instructions",
    ],
  },

  // ---------------------------------------------------------------------------
  // Exclusions — reduce false positives for your project
  // ---------------------------------------------------------------------------
  exclude: {
    /** Directory names to skip when recursing (e.g. node_modules, __mocks__) */
    dirs: ["node_modules", "__mocks__", ".git"],
    /** Regex patterns (strings) for file paths to exclude from all scans */
    filePatterns: ["\\.spec\\.ts$", "\\.test\\.ts$", "\\.bak$"],
    /** Path segments: skip PHI-in-logs scan if file path contains any of these */
    phiLogPathSegments: ["test", "verification", "__mocks__"],      
    /** Path segments: skip secret scan if file path contains any of these */
    secretPathSegments: ["__mocks__", path.join("test", "mocks")],
    /** Entity filenames to skip in encryption check (e.g. audit-log.entity.ts, system-configuration.entity.ts) */
    encryptionEntityFiles: [
      "ai-audit-log.entity.ts",
      "audit-log.entity.ts",
      "shared-content.entity.ts",
      "system-configuration.entity.ts",
      "system-process.entity.ts",
    ],
  },

  // ---------------------------------------------------------------------------
  // PHI identifiers — terms that suggest PHI in logs/audit payloads
  // ---------------------------------------------------------------------------
  /** Leave empty or omit to use built-in HIPAA list. Add project-specific field names if needed. */
  phiIdentifiers: [
    "email",
    "ssn",
    "social_security_number",
    "medical_record_number",
    "mrn",
    "dob",
    "date_of_birth",
    "birth_date",
    "address",
    "phone",
    "street",
    "city",
    "state",
    "zip",
    "postal_code",
    "credit_card",
    "creditcard",
    "account_number",
  ],

  // ---------------------------------------------------------------------------
  // Log patterns — how your app logs (regex source strings)
  // ---------------------------------------------------------------------------
  /** Regex sources to detect log calls. Default: Nest/Node (console.log, this.logger.*, logger.*) */
  logPatterns: [
    "console\\.log",
    "this\\.logger\\.(log|debug|warn|error|verbose)",
    "logger\\.(log|debug|warn|error|verbose)",
  ],

  // ---------------------------------------------------------------------------
  // Audit payload redaction — function names that indicate PHI is redacted
  // ---------------------------------------------------------------------------
  /** If audit payload (oldValues/newValues) uses any of these, the check passes for that file */
  redactionFunctionNames: [
    "redactPHIFromObject",
    "createSafeLogObject",
    "redactPHIFromString",
  ],
  /** File path segments that define the audit API (excluded from payload check) */
  auditServicePathSegments: ["audit.service"],

  // ---------------------------------------------------------------------------
  // Which checks to run
  // ---------------------------------------------------------------------------
  checks: {
    rls: true,
    phiInLogs: true,
    secrets: true,
    bypassRls: true,
    auditPayloadPhi: true,
    encryptionOnEntities: true,
  },

  // ---------------------------------------------------------------------------
  // Optional: display name for report header
  // ---------------------------------------------------------------------------
  projectName: "My Application",
};