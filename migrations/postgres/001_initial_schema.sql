-- ============================================================================
-- ORION Enterprise PostgreSQL Initial Schema Migration (001_initial_schema.sql)
-- Parity with SQLite migrations 001..009
-- ============================================================================

-- 1. INSTITUTIONS / ORGANIZATIONS
CREATE TABLE IF NOT EXISTS institutions (
    id BIGSERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT,
    contact TEXT,
    verificationStatus TEXT NOT NULL DEFAULT 'unverified',
    entityType TEXT NOT NULL DEFAULT 'Startup',
    sectorTags TEXT NOT NULL DEFAULT '',
    turnoverBand TEXT NOT NULL DEFAULT 'under_5cr',
    manufacturingCapability TEXT NOT NULL DEFAULT 'none',
    registrationStatus TEXT NOT NULL DEFAULT 'none',
    dpiitNumber TEXT NOT NULL DEFAULT '',
    udyamNumber TEXT NOT NULL DEFAULT '',
    msmeClass TEXT NOT NULL DEFAULT '',
    nicCode TEXT NOT NULL DEFAULT '',
    createdAt BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
);

CREATE INDEX IF NOT EXISTS idx_institutions_verification ON institutions(verificationStatus);
CREATE INDEX IF NOT EXISTS idx_institutions_status_name ON institutions(verificationStatus, LOWER(name));

-- 2. USERS
CREATE TABLE IF NOT EXISTS users (
    id BIGSERIAL PRIMARY KEY,
    username TEXT UNIQUE,
    password TEXT,
    name TEXT,
    role TEXT DEFAULT 'worker',
    organizationId BIGINT REFERENCES institutions(id) ON DELETE SET NULL,
    createdAt BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
);

CREATE INDEX IF NOT EXISTS idx_users_org ON users(organizationId);
CREATE INDEX IF NOT EXISTS idx_users_org_name ON users(organizationId, LOWER(name));

-- 3. SESSIONS
CREATE TABLE IF NOT EXISTS sessions (
    tokenHash TEXT PRIMARY KEY,
    userId BIGINT NOT NULL,
    createdAt BIGINT NOT NULL,
    expiresAt BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(userId);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expiresAt);

-- 4. PASSWORD RESET TOKENS
CREATE TABLE IF NOT EXISTS password_reset_tokens (
    tokenHash TEXT PRIMARY KEY,
    userId BIGINT NOT NULL,
    createdAt BIGINT NOT NULL,
    expiresAt BIGINT NOT NULL,
    usedAt BIGINT
);

CREATE INDEX IF NOT EXISTS idx_password_reset_expiry ON password_reset_tokens(expiresAt);

-- 5. PROJECTS
CREATE TABLE IF NOT EXISTS projects (
    id BIGSERIAL PRIMARY KEY,
    name TEXT,
    progress INTEGER DEFAULT 0,
    status TEXT DEFAULT 'In Planning',
    organizationId BIGINT REFERENCES institutions(id) ON DELETE CASCADE,
    sector TEXT NOT NULL DEFAULT '',
    projectType TEXT NOT NULL DEFAULT 'r_and_d',
    budget DOUBLE PRECISION NOT NULL DEFAULT 0,
    createdAt BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
);

CREATE INDEX IF NOT EXISTS idx_projects_org ON projects(organizationId);
CREATE INDEX IF NOT EXISTS idx_projects_org_name ON projects(organizationId, LOWER(name));

-- 6. TASKS
CREATE TABLE IF NOT EXISTS tasks (
    id BIGSERIAL PRIMARY KEY,
    projectId BIGINT REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT,
    description TEXT DEFAULT '',
    assignedTo BIGINT,
    createdBy BIGINT,
    status TEXT,
    priority TEXT DEFAULT 'normal',
    progress INTEGER DEFAULT 0,
    deadline TEXT,
    createdAt BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
);

CREATE INDEX IF NOT EXISTS idx_tasks_assignedTo ON tasks(assignedTo);
CREATE INDEX IF NOT EXISTS idx_tasks_createdBy ON tasks(createdBy);
CREATE INDEX IF NOT EXISTS idx_tasks_projectId ON tasks(projectId);
CREATE INDEX IF NOT EXISTS idx_tasks_project_id_desc ON tasks(projectId, id DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee_id_desc ON tasks(assignedTo, id DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_createdby_id_desc ON tasks(createdBy, id DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(projectId, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_deadline_id ON tasks(deadline, id);

-- 7. SUBTASKS
CREATE TABLE IF NOT EXISTS subtasks (
    id BIGSERIAL PRIMARY KEY,
    parentTaskId BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    assignedTo BIGINT NOT NULL,
    createdBy BIGINT NOT NULL,
    organizationId BIGINT,
    dueDate TEXT,
    priority TEXT DEFAULT 'normal',
    weight DOUBLE PRECISION NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'in_progress',
    submissionText TEXT DEFAULT '',
    evidenceUrl TEXT DEFAULT '',
    submittedAt BIGINT,
    reviewedBy BIGINT,
    reviewedAt BIGINT,
    reviewComment TEXT DEFAULT '',
    createdAt BIGINT NOT NULL,
    updatedAt BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subtasks_parent ON subtasks(parentTaskId, status);
CREATE INDEX IF NOT EXISTS idx_subtasks_parent_id ON subtasks(parentTaskId, id);
CREATE INDEX IF NOT EXISTS idx_subtasks_assignee ON subtasks(assignedTo, status);

-- 8. SUBTASK EVENTS
CREATE TABLE IF NOT EXISTS subtask_events (
    id BIGSERIAL PRIMARY KEY,
    subtaskId BIGINT NOT NULL REFERENCES subtasks(id) ON DELETE CASCADE,
    actorId BIGINT NOT NULL,
    event TEXT NOT NULL,
    details TEXT DEFAULT '',
    createdAt BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subtask_events_subtask ON subtask_events(subtaskId, createdAt);

-- 9. TASK REPORTS
CREATE TABLE IF NOT EXISTS task_reports (
    id BIGSERIAL PRIMARY KEY,
    taskId BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    submittedBy BIGINT NOT NULL,
    proposedProgress INTEGER NOT NULL,
    reportText TEXT,
    status TEXT DEFAULT 'pending',
    reviewedBy BIGINT,
    reviewComment TEXT,
    createdAt BIGINT NOT NULL,
    reviewedAt BIGINT
);

CREATE INDEX IF NOT EXISTS idx_reports_taskId ON task_reports(taskId);
CREATE INDEX IF NOT EXISTS idx_reports_status ON task_reports(status);
CREATE INDEX IF NOT EXISTS idx_reports_submittedBy ON task_reports(submittedBy);
CREATE INDEX IF NOT EXISTS idx_reports_reviewedBy ON task_reports(reviewedBy);

-- 10. UPDATES / AUDIT LOG
CREATE TABLE IF NOT EXISTS updates (
    id BIGSERIAL PRIMARY KEY,
    author TEXT,
    text TEXT,
    timestamp BIGINT,
    organizationId BIGINT
);

CREATE INDEX IF NOT EXISTS idx_updates_org ON updates(organizationId);
CREATE INDEX IF NOT EXISTS idx_updates_org_timestamp ON updates(organizationId, timestamp DESC, id DESC);

-- 11. ORGANIZATION MEMBERSHIPS
CREATE TABLE IF NOT EXISTS organization_memberships (
    userId BIGINT NOT NULL,
    organizationId BIGINT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    createdAt BIGINT NOT NULL,
    PRIMARY KEY (userId, organizationId)
);

CREATE INDEX IF NOT EXISTS idx_org_memberships_org ON organization_memberships(organizationId, role);

-- 12. ORGANIZATION INVITES
CREATE TABLE IF NOT EXISTS organization_invites (
    id BIGSERIAL PRIMARY KEY,
    organizationId BIGINT NOT NULL,
    codeHash TEXT NOT NULL UNIQUE,
    createdBy BIGINT NOT NULL,
    createdAt BIGINT NOT NULL,
    expiresAt BIGINT NOT NULL,
    maxUses INTEGER NOT NULL DEFAULT 1,
    usedCount INTEGER NOT NULL DEFAULT 0,
    revokedAt BIGINT
);

CREATE INDEX IF NOT EXISTS idx_invites_org ON organization_invites(organizationId, revokedAt);

-- 13. ORGANIZATION INVITE EVENTS
CREATE TABLE IF NOT EXISTS organization_invite_events (
    id BIGSERIAL PRIMARY KEY,
    inviteId BIGINT NOT NULL,
    actorId BIGINT NOT NULL,
    event TEXT NOT NULL,
    createdAt BIGINT NOT NULL
);

-- 14. ORGANIZATION APPLICATIONS
CREATE TABLE IF NOT EXISTS organization_applications (
    id BIGSERIAL PRIMARY KEY,
    legalName TEXT NOT NULL,
    type TEXT NOT NULL,
    officialEmail TEXT NOT NULL,
    contactName TEXT NOT NULL,
    contactRole TEXT DEFAULT '',
    website TEXT DEFAULT '',
    description TEXT DEFAULT '',
    contact TEXT DEFAULT '',
    country TEXT DEFAULT '',
    applicantId BIGINT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending_verification',
    reviewedBy BIGINT,
    reviewComment TEXT DEFAULT '',
    createdAt BIGINT NOT NULL,
    reviewedAt BIGINT,
    institutionId BIGINT
);

CREATE INDEX IF NOT EXISTS idx_org_apps_status ON organization_applications(status, createdAt);

-- 15. API RATE LIMITS
CREATE TABLE IF NOT EXISTS api_rate_limits (
    bucketKey TEXT PRIMARY KEY,
    windowStart BIGINT NOT NULL,
    requestCount INTEGER NOT NULL
);

-- 16. ASSISTANT CONVERSATIONS
CREATE TABLE IF NOT EXISTS assistant_conversations (
    id BIGSERIAL PRIMARY KEY,
    userId BIGINT NOT NULL,
    projectId BIGINT,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    createdAt BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_assistant_conv_user ON assistant_conversations(userId, projectId, createdAt DESC);

-- 17. GOVERNMENT SCHEMES CATALOG
CREATE TABLE IF NOT EXISTS government_schemes (
    id BIGSERIAL PRIMARY KEY,
    title TEXT NOT NULL,
    ministry TEXT NOT NULL,
    sector TEXT NOT NULL,
    description TEXT NOT NULL,
    eligibilityCriteria TEXT NOT NULL,
    maxFundingAmount DOUBLE PRECISION DEFAULT 0,
    subsidyPercentage DOUBLE PRECISION DEFAULT 0,
    deadline BIGINT,
    portalUrl TEXT NOT NULL,
    sourceUrl TEXT NOT NULL,
    targetSectors TEXT NOT NULL DEFAULT '',
    allowedEntityTypes TEXT NOT NULL DEFAULT '',
    minTurnover DOUBLE PRECISION NOT NULL DEFAULT 0,
    maxTurnover DOUBLE PRECISION NOT NULL DEFAULT 0,
    minDvaPercentage DOUBLE PRECISION NOT NULL DEFAULT 0,
    requiredDocuments TEXT NOT NULL DEFAULT '',
    targetNicCodes TEXT NOT NULL DEFAULT '',
    allowedMsmeClasses TEXT NOT NULL DEFAULT '',
    lastVerified BIGINT NOT NULL,
    isSampleData INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    createdAt BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_schemes_sector ON government_schemes(sector, status);

-- 18. PROJECT SCHEME MATCHES
CREATE TABLE IF NOT EXISTS project_scheme_matches (
    id BIGSERIAL PRIMARY KEY,
    projectId BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    schemeId BIGINT NOT NULL REFERENCES government_schemes(id) ON DELETE CASCADE,
    matchScore INTEGER NOT NULL DEFAULT 0,
    matchReason TEXT DEFAULT '',
    applicationStatus TEXT NOT NULL DEFAULT 'recommended',
    appliedAt BIGINT,
    notes TEXT DEFAULT '',
    UNIQUE(projectId, schemeId)
);

CREATE INDEX IF NOT EXISTS idx_scheme_matches_proj ON project_scheme_matches(projectId, schemeId);

-- 19. SCHEME COMPLIANCE READINESS
CREATE TABLE IF NOT EXISTS scheme_compliance_readiness (
    projectId BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    schemeId BIGINT NOT NULL REFERENCES government_schemes(id) ON DELETE CASCADE,
    criterionKey TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    documentRef TEXT NOT NULL DEFAULT '',
    selfAttested INTEGER NOT NULL DEFAULT 1,
    updatedAt BIGINT NOT NULL,
    PRIMARY KEY(projectId, schemeId, criterionKey)
);

CREATE INDEX IF NOT EXISTS idx_scheme_readiness_proj ON scheme_compliance_readiness(projectId, schemeId);
