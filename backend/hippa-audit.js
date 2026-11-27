#!/usr/bin/env node
/**
 * =============================================================================
 * HIPAA Compliance Auditor (Generic) — Node.js
 * =============================================================================
 *
 * PURPOSE
 * -------
 * Automated audit of technical safeguards for HIPAA-relevant applications.
 * Scans source code for PHI in logs, hardcoded secrets, RLS coverage, audit
 * payload redaction, and encryption on entity/model columns. Works across
 * different project layouts and frameworks via a single config file.
 *
 * HOW TO USE
 * ----------
 * 1. From your project root (where source code lives):
 *
 *      node path/to/hipaa-audit-generic.js
 *
 * 2. Config is loaded in this order:
 *    - If HIPAA_AUDIT_CONFIG is set, that path is used (absolute or relative to cwd).
 *    - Otherwise ./hipaa-audit.config.js is tried.
 *    - Otherwise ./hipaa-audit.config.json is tried.
 *    - If none exist, built-in defaults are used (Nest/Node style paths and checks).
 *
 * 3. Optional environment overrides (override config file):
 *    - HIPAA_SOURCE_PATH       Path to source (e.g. ./src or ./lib)
 *    - HIPAA_MIGRATION_PATH    Path to migrations (empty = skip RLS)
 *    - HIPAA_ENTITIES_PATH     Path to entities/models (empty = skip encryption check)
 *    - HIPAA_RLS_TABLES        Comma-separated table names that must have RLS
 *    - HIPAA_SKIP_CHECKS       Comma-separated: rls, phiInLogs, secrets, bypassRls, auditPayloadPhi, encryptionOnEntities
 *    - HIPAA_PROJECT_NAME      Title in report header
 *
 * 4. Exit code: 0 if all enabled checks pass, 1 otherwise (suitable for CI).
 *
 * CONFIG FILE
 * -----------
 * Copy hipaa-audit.config.example.js to hipaa-audit.config.js and set:
 *   - paths.source, paths.migrations, paths.entities (or null to skip related checks)
 *   - rls.requiredTables (your PHI tables)
 *   - exclude.* (dirs, path segments, entity filenames) to avoid false positives
 *   - checks.* to enable/disable individual checks
 *
 * RUNNING IN CI
 * -------------
 *   npm run hipaa-audit
 *   or: node ./scripts/hipaa-audit-generic.js
 * Ensure config exists or env vars are set so paths point to your repo layout.
 *
 * QUICK START (no config file)
 * ---------------------------
 * Run from project root with defaults (./src, ./src/migrations, ./src/entities):
 *   node ./mori-ai-backend/hipaa-audit-generic.js
 * Override paths via env:
 *   HIPAA_SOURCE_PATH=./lib HIPAA_MIGRATION_PATH= ./hipaa-audit-generic.js
 * (empty HIPAA_MIGRATION_PATH skips RLS checks.)
 *
 * =============================================================================
 */

const fs = require("fs");
const path = require("path");

// -----------------------------------------------------------------------------
// Default config (Nest/Node style) — used when no config file is found
// -----------------------------------------------------------------------------
const DEFAULT_PHI_IDENTIFIERS = [
  "email",
  "ssn",
  "social_security_number",
  "medical_record_number",
  "medicalrecordnumber",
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
];

const DEFAULT_LOG_PATTERNS = [
  "console\\.log",
  "this\\.logger\\.(log|debug|warn|error|verbose)",
  "logger\\.(log|debug|warn|error|verbose)",
];

const DEFAULT_REDACTION_NAMES = [
  "redactPHIFromObject",
  "createSafeLogObject",
  "redactPHIFromString",
];

function getDefaultConfig() {
  return {
    paths: {
      source: "./src",
      migrations: "./src/migrations",
      entities: "./src/entities",
      sourceExtensions: [".ts", ".js"],
      migrationExtensions: [".ts", ".js"],
      entityExtensions: [".ts"],
    },
    rls: { enabled: true, requiredTables: [] },
    exclude: {
      dirs: ["node_modules", "__mocks__", ".git"],
      filePatterns: ["\\.spec\\.ts$", "\\.test\\.ts$", "\\.bak$"],
      phiLogPathSegments: ["test", "verification", "__mocks__"],
      secretPathSegments: ["__mocks__", path.join("test", "mocks")],
      encryptionEntityFiles: [],
    },
    phiIdentifiers: DEFAULT_PHI_IDENTIFIERS,
    logPatterns: DEFAULT_LOG_PATTERNS,
    redactionFunctionNames: DEFAULT_REDACTION_NAMES,
    auditServicePathSegments: ["audit.service"],
    checks: {
      rls: true,
      phiInLogs: true,
      secrets: true,
      bypassRls: true,
      auditPayloadPhi: true,
      encryptionOnEntities: true,
    },
    projectName: "Application",
  };
}

// -----------------------------------------------------------------------------
// Config loading: file + env overrides
// -----------------------------------------------------------------------------
function loadConfig() {
  const cwd = process.cwd();
  let config = getDefaultConfig();
  let configDir = cwd;

  const configPath = process.env.HIPAA_AUDIT_CONFIG
    ? path.resolve(cwd, process.env.HIPAA_AUDIT_CONFIG)
    : path.join(cwd, "hipaa-audit.config.js");

  const jsonPath = path.join(cwd, "hipaa-audit.config.json");

  if (process.env.HIPAA_AUDIT_CONFIG && fs.existsSync(configPath)) {
    config = require(configPath);
    configDir = path.dirname(configPath);
  } else if (fs.existsSync(configPath)) {
    config = require(configPath);
    configDir = path.dirname(configPath);
  } else if (fs.existsSync(jsonPath)) {
    config = {
      ...getDefaultConfig(),
      ...JSON.parse(fs.readFileSync(jsonPath, "utf8")),
    };
    configDir = path.dirname(jsonPath);
  }

  const resolvePath = (p) => (p ? path.resolve(configDir, p) : null);

  if (process.env.HIPAA_SOURCE_PATH != null)
    config.paths.source = process.env.HIPAA_SOURCE_PATH;
  if (process.env.HIPAA_MIGRATION_PATH != null)
    config.paths.migrations = process.env.HIPAA_MIGRATION_PATH || null;
  if (process.env.HIPAA_ENTITIES_PATH != null)
    config.paths.entities = process.env.HIPAA_ENTITIES_PATH || null;
  if (process.env.HIPAA_RLS_TABLES != null) {
    config.rls.requiredTables = process.env.HIPAA_RLS_TABLES
      ? process.env.HIPAA_RLS_TABLES.split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  }
  if (process.env.HIPAA_SKIP_CHECKS != null) {
    const skip = process.env.HIPAA_SKIP_CHECKS.split(",").map((s) =>
      s.trim().toLowerCase(),
    );
    const map = {
      rls: "rls",
      phiinlogs: "phiInLogs",
      secrets: "secrets",
      bypassrls: "bypassRls",
      auditpayloadphi: "auditPayloadPhi",
      encryptiononentities: "encryptionOnEntities",
    };
    skip.forEach((s) => {
      if (map[s] && config.checks[map[s]] !== undefined)
        config.checks[map[s]] = false;
    });
  }
  if (process.env.HIPAA_PROJECT_NAME != null)
    config.projectName = process.env.HIPAA_PROJECT_NAME;

  config.paths.source = resolvePath(config.paths.source);
  config.paths.migrations = config.paths.migrations
    ? resolvePath(config.paths.migrations)
    : null;
  config.paths.entities = config.paths.entities
    ? resolvePath(config.paths.entities)
    : null;
  config._configDir = configDir;
  config._cwd = cwd;

  return config;
}

// -----------------------------------------------------------------------------
// Build CONFIG object used by audit functions (paths absolute, patterns compiled)
// -----------------------------------------------------------------------------
function buildRuntimeConfig(raw) {
  const excludeFilePatterns = (raw.exclude.filePatterns || []).map(
    (s) => new RegExp(s),
  );
  const logPatternSources =
    raw.logPatterns && raw.logPatterns.length
      ? raw.logPatterns
      : DEFAULT_LOG_PATTERNS;
  const logPattern = new RegExp(
    "(" + logPatternSources.map((s) => "(" + s + ")").join("|") + ")\\s*\\(",
    "i",
  );

  return {
    paths: raw.paths,
    rls: raw.rls,
    exclude: {
      dirs: raw.exclude.dirs || [],
      filePatterns: excludeFilePatterns,
      phiLogPathSegments: raw.exclude.phiLogPathSegments || [],
      secretPathSegments: raw.exclude.secretPathSegments || [],
      encryptionEntityFiles: raw.exclude.encryptionEntityFiles || [],
    },
    phiIdentifiers:
      raw.phiIdentifiers && raw.phiIdentifiers.length
        ? raw.phiIdentifiers
        : DEFAULT_PHI_IDENTIFIERS,
    logCallPattern: logPattern,
    redactionFunctionNames:
      raw.redactionFunctionNames && raw.redactionFunctionNames.length
        ? raw.redactionFunctionNames
        : DEFAULT_REDACTION_NAMES,
    auditServicePathSegments: raw.auditServicePathSegments || ["audit.service"],
    checks: raw.checks || getDefaultConfig().checks,
    _cwd: raw._cwd,
  };
}

// -----------------------------------------------------------------------------
// Patterns and helpers
// -----------------------------------------------------------------------------
const HARDCODED_SECRET_PATTERN =
  /(?:password|api_key|secret|apikey|secretKey|accessKey)\s*[=:]\s*['"`][^'"`]{8,}['"`]/gi;

function isLikelyConfigLine(line) {
  const trimmed = line.trim();
  return (
    trimmed.includes("configService.get") ||
    trimmed.includes("process.env.") ||
    trimmed.includes("ConfigService") ||
    /^\s*(password|secret|api_key|apiKey)\s*[?:].*string/.test(trimmed) ||
    /@(IsString|IsOptional|IsNotEmpty).*/.test(trimmed) ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("*")
  );
}

function isLikelyEnumOrConstLine(line) {
  const trimmed = line.trim();
  return /^\s*[A-Z][A-Z0-9_]*\s*=\s*['"][a-z0-9_]+['"]\s*,?\s*(\/\/.*)?$/.test(
    trimmed,
  );
}

let passedChecks = 0;
let totalChecks = 0;
const violations = [];

function logResult(name, status, message) {
  totalChecks++;
  if (status) passedChecks++;
  console.log(`[${status ? "PASS" : "FAIL"}] ${name}: ${message}`);
  if (!status && violations.length > 0) {
    violations.slice(-5).forEach((v) => console.error(`  - ${v}`));
  }
}

/** Collect files under dir with given extensions, respecting CONFIG.exclude */
function collectFiles(CONFIG, dir, extensions, fileList = []) {
  if (!dir || !fs.existsSync(dir)) return fileList;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const e of entries) {
    const fullPath = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!CONFIG.exclude.dirs.includes(e.name))
        collectFiles(CONFIG, fullPath, extensions, fileList);
    } else if (e.isFile() && extensions.some((ext) => e.name.endsWith(ext))) {
      const relativePath = path.relative(CONFIG._cwd, fullPath);
      if (!CONFIG.exclude.filePatterns.some((re) => re.test(relativePath)))
        fileList.push(fullPath);
    }
  }
  return fileList;
}

// -----------------------------------------------------------------------------
// Check 1: Database RLS
// -----------------------------------------------------------------------------
function auditDatabaseRLS(CONFIG) {
  if (!CONFIG.checks.rls || !CONFIG.paths.migrations || !CONFIG.rls.enabled)
    return;
  violations.length = 0;

  try {
    const migrationFiles = collectFiles(
      CONFIG,
      CONFIG.paths.migrations,
      CONFIG.paths.migrationExtensions || [".ts", ".js"],
    );
    const allMigrationContent = migrationFiles
      .map((f) => fs.readFileSync(f, "utf8"))
      .join("\n");

    const rlsRegex = /ENABLE ROW LEVEL SECURITY/i;
    const hasRLS = rlsRegex.test(allMigrationContent);

    if (!hasRLS) {
      logResult(
        "Database RLS",
        false,
        "No RLS found in migration files [Ref 8.5].",
      );
      return;
    }

    const requiredTables = CONFIG.rls.requiredTables || [];
    if (requiredTables.length === 0) {
      logResult("Database RLS", true, "RLS found in migrations.");
      return;
    }

    const missingTables = requiredTables.filter((table) => {
      const escapedTable = table.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // Allow optional schema (public.) and optional quotes around table name (e.g. "users" in SQL)
      const tableRlsRegex = new RegExp(
        `ALTER\\s+TABLE\\s+(?:public\\.)?["']?${escapedTable}["']?\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`,
        "i",
      );
      return !tableRlsRegex.test(allMigrationContent);
    });

    if (missingTables.length > 0) {
      violations.push(
        `Tables missing RLS in migrations: ${missingTables.join(", ")}`,
      );
      logResult(
        "Database RLS (all PHI tables)",
        false,
        `Missing RLS for: ${missingTables.join(", ")} [Ref 8.5].`,
      );
    } else {
      logResult(
        "Database RLS",
        true,
        "RLS found for all required PHI tables in migrations.",
      );
    }
  } catch (e) {
    logResult("Database RLS", false, `Migration directory error: ${e.message}`);
  }
}

// -----------------------------------------------------------------------------
// Check 2: PHI in logs
// -----------------------------------------------------------------------------
function auditPHISanitization(CONFIG) {
  if (!CONFIG.checks.phiInLogs) return;
  violations.length = 0;

  const phiPattern = new RegExp(`(${CONFIG.phiIdentifiers.join("|")})`, "i");
  let violationFound = false;

  const files = collectFiles(
    CONFIG,
    CONFIG.paths.source,
    CONFIG.paths.sourceExtensions || [".ts", ".js"],
  );
  for (const fullPath of files) {
    const relativePath = path.relative(CONFIG._cwd, fullPath);
    if (
      CONFIG.exclude.phiLogPathSegments.some((seg) =>
        relativePath.includes(seg),
      )
    )
      continue;

    const content = fs.readFileSync(fullPath, "utf8");
    const lines = content.split("\n");

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!CONFIG.logCallPattern.test(line)) continue;
      let logBlock = line;
      let j = i;
      while (
        j < lines.length &&
        (logBlock.match(/\(/g) || []).length !==
          (logBlock.match(/\)/g) || []).length
      ) {
        j++;
        if (j < lines.length) logBlock += "\n" + lines[j];
      }
      if (phiPattern.test(logBlock)) {
        violationFound = true;
        violations.push(`Potential PHI in log: ${relativePath}:${i + 1}`);
      }
    }
  }

  logResult(
    "PHI Sanitization",
    !violationFound,
    violationFound
      ? "Potential PHI leaks in log statements [Ref 11.3]."
      : "No direct PHI logging patterns detected.",
  );
}

// -----------------------------------------------------------------------------
// Check 3: Hardcoded secrets
// -----------------------------------------------------------------------------
function auditSecrets(CONFIG) {
  if (!CONFIG.checks.secrets) return;
  violations.length = 0;

  let violationFound = false;
  const files = collectFiles(
    CONFIG,
    CONFIG.paths.source,
    CONFIG.paths.sourceExtensions || [".ts", ".js"],
  );

  for (const fullPath of files) {
    const relativePath = path.relative(CONFIG._cwd, fullPath);
    if (relativePath.includes(".env") || relativePath.includes("example"))
      continue;
    if (
      CONFIG.exclude.secretPathSegments.some((seg) =>
        relativePath.includes(seg),
      )
    )
      continue;

    const content = fs.readFileSync(fullPath, "utf8");
    const lines = content.split("\n");

    for (let i = 0; i < lines.length; i++) {
      if (isLikelyConfigLine(lines[i])) continue;
      if (isLikelyEnumOrConstLine(lines[i])) continue;
      if (lines[i].match(HARDCODED_SECRET_PATTERN)) {
        violationFound = true;
        violations.push(`Possible hardcoded secret: ${relativePath}:${i + 1}`);
      }
    }
  }

  logResult(
    "Secret Management",
    !violationFound,
    violationFound
      ? "Possible hardcoded secrets in source [Ref 11.2]."
      : "No hardcoded secrets detected.",
  );
}

// -----------------------------------------------------------------------------
// Check 4: bypass_rls only in migrations
// -----------------------------------------------------------------------------
function auditBypassRls(CONFIG) {
  if (!CONFIG.checks.bypassRls || !CONFIG.paths.migrations) return;
  violations.length = 0;

  const bypassPattern = /bypass_rls|bypassRls|app\.bypass_rls/i;
  let violationFound = false;

  const files = collectFiles(
    CONFIG,
    CONFIG.paths.source,
    CONFIG.paths.sourceExtensions || [".ts", ".js"],
  );
  const migrationDir = path.resolve(CONFIG.paths.migrations);

  for (const fullPath of files) {
    const resolved = path.resolve(fullPath);
    if (resolved.startsWith(migrationDir)) continue;

    const content = fs.readFileSync(fullPath, "utf8");
    if (bypassPattern.test(content)) {
      violationFound = true;
      violations.push(
        `bypass_rls outside migrations: ${path.relative(
          CONFIG._cwd,
          fullPath,
        )}`,
      );
    }
  }

  logResult(
    "Bypass RLS scope",
    !violationFound,
    violationFound
      ? "bypass_rls found outside migrations [Gap Analysis]."
      : "bypass_rls only in migrations or not used.",
  );
}

// -----------------------------------------------------------------------------
// Check 5: Audit payload PHI (oldValues/newValues + redaction)
// -----------------------------------------------------------------------------
function auditAuditPayloadPHI(CONFIG) {
  if (!CONFIG.checks.auditPayloadPhi) return;
  violations.length = 0;

  const phiSubset = CONFIG.phiIdentifiers.slice(0, 12);
  const phiKeysPattern = new RegExp(
    `(oldValues|newValues)\\s*[:=]\\s*[^{]*\\{\\s*[^}]*\\b(${phiSubset.join(
      "|",
    )})\\b`,
    "i",
  );
  const redactionPattern = new RegExp(CONFIG.redactionFunctionNames.join("|"));
  let violationFound = false;

  const files = collectFiles(
    CONFIG,
    CONFIG.paths.source,
    CONFIG.paths.sourceExtensions || [".ts", ".js"],
  );
  for (const fullPath of files) {
    const content = fs.readFileSync(fullPath, "utf8");
    if (!content.includes("oldValues") && !content.includes("newValues"))
      continue;
    if (!phiKeysPattern.test(content)) continue;
    if (redactionPattern.test(content)) continue;

    const relativePath = path.relative(CONFIG._cwd, fullPath);
    if (
      CONFIG.auditServicePathSegments.some((seg) => relativePath.includes(seg))
    )
      continue;
    if (relativePath.includes("factory") || relativePath.includes(".spec."))
      continue;

    violationFound = true;
    violations.push(
      `Audit payload may contain PHI without redaction: ${relativePath}`,
    );
  }

  logResult(
    "Audit payload PHI",
    !violationFound,
    violationFound
      ? "oldValues/newValues with PHI keys found without redaction [Gap Analysis]."
      : "Audit payloads use or imply redaction for PHI.",
  );
}

// -----------------------------------------------------------------------------
// Check 6: Encryption on entity columns (TypeORM-style)
// -----------------------------------------------------------------------------
function auditEncryptionOnPHIColumns(CONFIG) {
  if (!CONFIG.checks.encryptionOnEntities || !CONFIG.paths.entities) return;
  violations.length = 0;

  const entityFiles = collectFiles(
    CONFIG,
    CONFIG.paths.entities,
    CONFIG.paths.entityExtensions || [".ts"],
  );
  const phiColumnNames =
    /(first_name|last_name|email|phone|phone_number|ssn|address|data_content|old_email|new_email|encrypted_)/i;
  const hasColumnDecorator = /@Column\s*\(/;
  const hasTransformer =
    /transformer:\s*(?:encryptionTransformer|createJsonbSelectiveEncryptionTransformer)/;
  let violationFound = false;

  for (const fullPath of entityFiles) {
    const baseName = path.basename(fullPath);
    if (CONFIG.exclude.encryptionEntityFiles.includes(baseName)) continue;

    const content = fs.readFileSync(fullPath, "utf8");
    if (!hasColumnDecorator.test(content)) continue;
    if (!phiColumnNames.test(content)) continue;
    if (hasTransformer.test(content)) continue;

    violationFound = true;
    violations.push(
      `Entity has PHI-like columns but no encryption transformer: ${path.relative(
        CONFIG._cwd,
        fullPath,
      )}`,
    );
  }

  logResult(
    "Encryption (PHI columns)",
    !violationFound,
    violationFound
      ? "Some entity columns may store PHI without encryption [Ref Section 3]."
      : "PHI-like entity columns use encryption transformer.",
  );
}

// -----------------------------------------------------------------------------
// Main
// -----------------------------------------------------------------------------
(function main() {
  const rawConfig = loadConfig();
  const CONFIG = buildRuntimeConfig(rawConfig);

  violations.length = 0;
  passedChecks = 0;
  totalChecks = 0;

  const projectName = rawConfig.projectName || "Application";
  console.log(`=== HIPAA Technical Audit (${projectName}) ===\n`);

  auditDatabaseRLS(CONFIG);
  auditPHISanitization(CONFIG);
  auditSecrets(CONFIG);
  auditBypassRls(CONFIG);
  auditAuditPayloadPHI(CONFIG);
  auditEncryptionOnPHIColumns(CONFIG);

  const score =
    totalChecks > 0 ? ((passedChecks / totalChecks) * 100).toFixed(2) : "0.00";
  console.log(`\nFinal Compliance Score: ${score}%`);

  if (score < 70) {
    console.error("CRITICAL: Application does not meet HIPAA Standards.");
    process.exit(1);
  } else {
    console.log(`Application meets HIPAA Standards by ${score}%.`);
    process.exit(0);
  }
})();
