#!/usr/bin/env node

// servers/mcp-engram/src/main/index.ts
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { GetPromptRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import * as os from "os";
import * as path2 from "path";

// servers/mcp-engram/src/storage/sqlite.ts
import Database from "better-sqlite3";
import * as fs from "fs";
import * as path from "path";

// servers/mcp-engram/src/storage/schema.ts
var SCHEMA_DDL = `
-- Single table for all node types (Entity, Event, Concept, Source, etc.)
CREATE TABLE IF NOT EXISTS nodes (
  name        TEXT PRIMARY KEY,
  node_type   TEXT NOT NULL,
  sub_type    TEXT,
  status      TEXT NOT NULL DEFAULT 'active',
  description TEXT,
  statement   TEXT,
  content     TEXT,
  confidence  REAL,
  properties  TEXT NOT NULL DEFAULT '{}',
  search_text TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS edges (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  from_node     TEXT NOT NULL REFERENCES nodes(name) ON DELETE CASCADE,
  to_node       TEXT NOT NULL REFERENCES nodes(name) ON DELETE CASCADE,
  relation_type TEXT NOT NULL,
  confidence    REAL,
  weight        REAL DEFAULT 0.5,
  context       TEXT,
  properties    TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(from_node, to_node, relation_type)
);

CREATE TABLE IF NOT EXISTS aliases (
  alias          TEXT NOT NULL,
  canonical_name TEXT NOT NULL REFERENCES nodes(name) ON DELETE CASCADE,
  match_score    REAL DEFAULT 1.0,
  PRIMARY KEY (alias, canonical_name)
);

CREATE TABLE IF NOT EXISTS observations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  node_name  TEXT NOT NULL REFERENCES nodes(name) ON DELETE CASCADE,
  content    TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- FTS5 full-text search
CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
  name,
  search_text,
  content='nodes',
  content_rowid='rowid'
);

-- Triggers to keep FTS index in sync
CREATE TRIGGER IF NOT EXISTS nodes_ai AFTER INSERT ON nodes BEGIN
  INSERT INTO nodes_fts(rowid, name, search_text) VALUES (new.rowid, new.name, new.search_text);
END;

CREATE TRIGGER IF NOT EXISTS nodes_ad AFTER DELETE ON nodes BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, name, search_text) VALUES('delete', old.rowid, old.name, old.search_text);
END;

CREATE TRIGGER IF NOT EXISTS nodes_au AFTER UPDATE ON nodes BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, name, search_text) VALUES('delete', old.rowid, old.name, old.search_text);
  INSERT INTO nodes_fts(rowid, name, search_text) VALUES (new.rowid, new.name, new.search_text);
END;

-- Indexes
CREATE INDEX IF NOT EXISTS idx_nodes_type ON nodes(node_type);
CREATE INDEX IF NOT EXISTS idx_nodes_sub_type ON nodes(node_type, sub_type);
CREATE INDEX IF NOT EXISTS idx_nodes_status ON nodes(status);
CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(from_node);
CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(to_node);
CREATE INDEX IF NOT EXISTS idx_edges_type ON edges(relation_type);
CREATE INDEX IF NOT EXISTS idx_aliases_alias ON aliases(alias);
CREATE INDEX IF NOT EXISTS idx_observations_node ON observations(node_name);
`;

// servers/mcp-engram/src/storage/fts.ts
function buildFtsQuery(raw) {
  const tokens = raw.replace(/[^\w\s]/g, " ").split(/\s+/).filter((t) => t.length > 0).map((t) => `"${t}"*`);
  if (tokens.length === 0) return "";
  return tokens.join(" OR ");
}

// servers/mcp-engram/src/storage/validation.ts
var PROVENANCE_REQUIRED_TYPES = /* @__PURE__ */ new Set([
  "Thought",
  "Proposition",
  "EmotionalEvent",
  "ReasoningChain",
  "ReasoningStep"
]);
function validateProvenance(db, nodeName) {
  const issues = [];
  const node = db.prepare("SELECT name, node_type, confidence FROM nodes WHERE name = ?").get(nodeName);
  if (!node) {
    return { valid: false, issues: [`Node "${nodeName}" not found`] };
  }
  if (PROVENANCE_REQUIRED_TYPES.has(node.node_type)) {
    const sourceEdge = db.prepare(
      `SELECT 1 FROM edges e
         JOIN nodes n ON n.name = e.to_node AND n.node_type = 'Source'
         WHERE e.from_node = ? AND e.relation_type = 'DERIVED_FROM'
         LIMIT 1`
    ).get(nodeName);
    if (!sourceEdge) {
      issues.push(
        `${node.node_type} "${nodeName}" has no DERIVED_FROM edge to a Source node`
      );
    }
  }
  if (node.confidence !== null && node.confidence < 0.5) {
    issues.push(
      `Confidence ${node.confidence} is below threshold (0.5) \u2014 node marked as candidate`
    );
  }
  return { valid: issues.length === 0, issues };
}

// servers/mcp-engram/src/storage/sqlite.ts
var NODE_COLUMNS = /* @__PURE__ */ new Set([
  "name",
  "node_type",
  "sub_type",
  "status",
  "description",
  "statement",
  "content",
  "confidence",
  "properties",
  "search_text",
  "created_at",
  "updated_at"
]);
var TEMPORAL_RELATION_TYPES = /* @__PURE__ */ new Set([
  "FOLLOWS",
  "CAUSES",
  "NEXT",
  "AFTER",
  "BEFORE",
  "PREVIOUS",
  "before",
  "after",
  "next",
  "previous",
  "causes",
  "causedBy"
]);
function buildSearchText(entity) {
  const parts = [entity.name];
  if (entity.description) parts.push(entity.description);
  if (entity.statement) parts.push(entity.statement);
  if (entity.content) parts.push(entity.content);
  if (entity.thoughtContent) parts.push(entity.thoughtContent);
  if (entity.definition) parts.push(entity.definition);
  if (entity.hypothesis) parts.push(entity.hypothesis);
  if (entity.conclusion) parts.push(entity.conclusion);
  return parts.join(" ");
}
function entityToRow(entity) {
  const nodeType = entity.entityType;
  const subType = entity.subType ?? null;
  const description = entity.description ?? null;
  const statement = entity.statement ?? null;
  const content = entity.content ?? entity.thoughtContent ?? null;
  const confidence = entity.confidence ?? entity.confidenceScore ?? null;
  const status = confidence !== null && confidence < 0.5 ? "candidate" : "active";
  const searchText = buildSearchText(entity);
  const props = {};
  for (const [k, v] of Object.entries(entity)) {
    if (k === "name" || k === "entityType" || k === "observations" || NODE_COLUMNS.has(k)) {
      continue;
    }
    if (v !== void 0 && v !== null) {
      props[k] = v;
    }
  }
  return {
    name: entity.name,
    nodeType,
    subType,
    status,
    description,
    statement,
    content,
    confidence,
    properties: JSON.stringify(props),
    searchText
  };
}
function rowToEntity(row) {
  const props = typeof row.properties === "string" ? JSON.parse(row.properties) : {};
  const entity = {
    name: row.name,
    entityType: row.node_type,
    observations: [],
    ...props
  };
  if (row.description) entity.description = row.description;
  if (row.statement) entity.statement = row.statement;
  if (row.content) entity.content = row.content;
  if (row.confidence !== null && row.confidence !== void 0)
    entity.confidence = row.confidence;
  if (row.sub_type) entity.subType = row.sub_type;
  return entity;
}
function rowToRelation(row) {
  const props = typeof row.properties === "string" ? JSON.parse(row.properties) : {};
  return {
    from: row.from_node,
    to: row.to_node,
    relationType: row.relation_type,
    context: row.context ?? void 0,
    confidenceScore: row.confidence ?? void 0,
    weight: row.weight ?? void 0,
    ...props
  };
}
var SqliteBackend = class {
  db;
  dbPath;
  constructor(dbPath) {
    this.dbPath = dbPath ?? process.env.MCP_ENGRAM_DB_PATH ?? path.join(
      process.env.HOME ?? process.env.USERPROFILE ?? ".",
      ".mcp-engram",
      "knowledge.db"
    );
  }
  // ---------- lifecycle ----------
  initialize() {
    const dir = path.dirname(this.dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new Database(this.dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA_DDL);
  }
  close() {
    this.db?.close();
  }
  // ---------- write ----------
  createNodes(nodes) {
    const upsert = this.db.prepare(`
      INSERT INTO nodes (name, node_type, sub_type, status, description, statement, content, confidence, properties, search_text)
      VALUES (@name, @nodeType, @subType, @status, @description, @statement, @content, @confidence, @properties, @searchText)
      ON CONFLICT(name) DO UPDATE SET
        node_type   = excluded.node_type,
        sub_type    = excluded.sub_type,
        status      = excluded.status,
        description = excluded.description,
        statement   = excluded.statement,
        content     = excluded.content,
        confidence  = excluded.confidence,
        properties  = excluded.properties,
        search_text = excluded.search_text,
        updated_at  = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    `);
    const insertObs = this.db.prepare(
      "INSERT INTO observations (node_name, content) VALUES (?, ?)"
    );
    const insertAlias = this.db.prepare(
      "INSERT OR IGNORE INTO aliases (alias, canonical_name) VALUES (?, ?)"
    );
    const tx = this.db.transaction((entities) => {
      for (const entity of entities) {
        const row = entityToRow(entity);
        upsert.run(row);
        if (entity.observations?.length) {
          for (const obs of entity.observations) {
            insertObs.run(entity.name, obs);
          }
        }
        if (entity.aliases?.length) {
          for (const alias of entity.aliases) {
            insertAlias.run(alias.toLowerCase(), entity.name);
          }
        }
      }
    });
    tx(nodes);
    return nodes;
  }
  createRelations(relations) {
    const upsert = this.db.prepare(`
      INSERT INTO edges (from_node, to_node, relation_type, confidence, weight, context, properties)
      VALUES (@from, @to, @relationType, @confidence, @weight, @context, @properties)
      ON CONFLICT(from_node, to_node, relation_type) DO UPDATE SET
        confidence = excluded.confidence,
        weight     = excluded.weight,
        context    = excluded.context,
        properties = excluded.properties
    `);
    const tx = this.db.transaction((rels) => {
      for (const rel of rels) {
        const props = {};
        for (const [k, v] of Object.entries(rel)) {
          if ([
            "from",
            "to",
            "relationType",
            "context",
            "confidenceScore",
            "weight"
          ].includes(k))
            continue;
          if (v !== void 0 && v !== null) props[k] = v;
        }
        upsert.run({
          from: rel.from,
          to: rel.to,
          relationType: rel.relationType,
          confidence: rel.confidenceScore ?? null,
          weight: rel.weight ?? 0.5,
          context: rel.context ?? null,
          properties: JSON.stringify(props)
        });
      }
    });
    tx(relations);
    return relations;
  }
  deleteNodes(names) {
    const del = this.db.prepare("DELETE FROM nodes WHERE name = ?");
    const tx = this.db.transaction((ns) => {
      for (const n of ns) del.run(n);
    });
    tx(names);
  }
  deleteRelations(relations) {
    const del = this.db.prepare(
      "DELETE FROM edges WHERE from_node = ? AND to_node = ? AND relation_type = ?"
    );
    const tx = this.db.transaction(
      (rels) => {
        for (const r of rels) del.run(r.from, r.to, r.relationType);
      }
    );
    tx(relations);
  }
  addObservations(observations) {
    const ins = this.db.prepare(
      "INSERT INTO observations (node_name, content) VALUES (?, ?)"
    );
    const tx = this.db.transaction(
      (obs) => {
        for (const o of obs) {
          for (const c of o.contents) {
            ins.run(o.nodeName, c);
          }
        }
      }
    );
    tx(observations);
  }
  // ---------- search ----------
  searchNodes(query, filter) {
    const limit = filter?.limit ?? 20;
    const ftsQuery = buildFtsQuery(query);
    let rows;
    if (ftsQuery) {
      if (filter?.nodeTypes?.length) {
        const placeholders = filter.nodeTypes.map(() => "?").join(",");
        rows = this.db.prepare(
          `SELECT n.*, bm25(nodes_fts) AS rank
             FROM nodes_fts fts
             JOIN nodes n ON n.rowid = fts.rowid
             WHERE nodes_fts MATCH ?
               AND n.node_type IN (${placeholders})
             ORDER BY rank
             LIMIT ?`
        ).all(ftsQuery, ...filter.nodeTypes, limit);
      } else {
        rows = this.db.prepare(
          `SELECT n.*, bm25(nodes_fts) AS rank
             FROM nodes_fts fts
             JOIN nodes n ON n.rowid = fts.rowid
             WHERE nodes_fts MATCH ?
             ORDER BY rank
             LIMIT ?`
        ).all(ftsQuery, limit);
      }
    } else {
      rows = [];
    }
    const entities = rows.map(rowToEntity);
    this.attachObservations(entities);
    const relations = this.getEdgesBetween(entities.map((e) => e.name));
    return { entities, relations };
  }
  getNodeByName(name) {
    const row = this.db.prepare("SELECT * FROM nodes WHERE name = ?").get(name);
    if (!row) {
      const alias = this.resolveAlias(name);
      if (alias) {
        return this.getNodeByName(alias);
      }
      return null;
    }
    const entity = rowToEntity(row);
    this.attachObservations([entity]);
    return entity;
  }
  getNodesByNames(names) {
    if (names.length === 0) return [];
    const placeholders = names.map(() => "?").join(",");
    const rows = this.db.prepare(`SELECT * FROM nodes WHERE name IN (${placeholders})`).all(...names);
    const entities = rows.map(rowToEntity);
    this.attachObservations(entities);
    return entities;
  }
  resolveAlias(alias) {
    const row = this.db.prepare(
      "SELECT canonical_name FROM aliases WHERE alias = ? ORDER BY match_score DESC LIMIT 1"
    ).get(alias.toLowerCase());
    return row?.canonical_name ?? null;
  }
  // ---------- graph traversal ----------
  exploreContext(nodeNames, options) {
    const maxDepth = options?.maxDepth ?? 2;
    const minWeight = options?.minWeight ?? 0;
    if (nodeNames.length === 0) return { entities: [], relations: [] };
    const placeholders = nodeNames.map(() => "?").join(",");
    const rows = this.db.prepare(
      `WITH RECURSIVE reachable(name, depth) AS (
           SELECT name, 0 FROM nodes WHERE name IN (${placeholders})
           UNION
           SELECT
             CASE WHEN e.from_node = r.name THEN e.to_node ELSE e.from_node END,
             r.depth + 1
           FROM reachable r
           JOIN edges e ON (e.from_node = r.name OR e.to_node = r.name)
           WHERE r.depth < ?
             AND COALESCE(e.weight, 0.5) >= ?
         )
         SELECT DISTINCT n.* FROM reachable r
         JOIN nodes n ON n.name = r.name`
    ).all(...nodeNames, maxDepth, minWeight);
    let entities = rows.map(rowToEntity);
    this.attachObservations(entities);
    if (options?.includeTypes?.length) {
      const types = new Set(options.includeTypes);
      entities = entities.filter((e) => types.has(e.entityType));
    }
    const relations = this.getEdgesBetween(entities.map((e) => e.name));
    return { entities, relations };
  }
  getTemporalSequence(startNode, options) {
    const direction = options?.direction ?? "both";
    const maxEvents = options?.maxEvents ?? 10;
    const temporalTypes = [...TEMPORAL_RELATION_TYPES].map(() => "?").join(",");
    const temporalParams = [...TEMPORAL_RELATION_TYPES];
    let rows;
    if (direction === "forward" || direction === "both") {
      const fwd = this.db.prepare(
        `WITH RECURSIVE seq(name, depth) AS (
             SELECT ?, 0
             UNION
             SELECT e.to_node, s.depth + 1
             FROM seq s
             JOIN edges e ON e.from_node = s.name
             WHERE e.relation_type IN (${temporalTypes})
               AND s.depth < ?
           )
           SELECT DISTINCT n.* FROM seq s JOIN nodes n ON n.name = s.name`
      ).all(startNode, ...temporalParams, maxEvents);
      rows = fwd;
    } else {
      rows = [];
    }
    if (direction === "backward" || direction === "both") {
      const bwd = this.db.prepare(
        `WITH RECURSIVE seq(name, depth) AS (
             SELECT ?, 0
             UNION
             SELECT e.from_node, s.depth + 1
             FROM seq s
             JOIN edges e ON e.to_node = s.name
             WHERE e.relation_type IN (${temporalTypes})
               AND s.depth < ?
           )
           SELECT DISTINCT n.* FROM seq s JOIN nodes n ON n.name = s.name`
      ).all(startNode, ...temporalParams, maxEvents);
      const seen = new Set(rows.map((r) => r.name));
      for (const r of bwd) {
        if (!seen.has(r.name)) {
          rows.push(r);
          seen.add(r.name);
        }
      }
    }
    const entities = rows.map(rowToEntity);
    this.attachObservations(entities);
    const relations = this.getEdgesBetween(entities.map((e) => e.name));
    return { entities, relations };
  }
  findShortestPath(from, to, maxDepth = 6) {
    const rows = this.db.prepare(
      `WITH RECURSIVE bfs(name, depth, path) AS (
           SELECT ?, 0, ?
           UNION
           SELECT
             CASE WHEN e.from_node = b.name THEN e.to_node ELSE e.from_node END,
             b.depth + 1,
             b.path || ',' || CASE WHEN e.from_node = b.name THEN e.to_node ELSE e.from_node END
           FROM bfs b
           JOIN edges e ON (e.from_node = b.name OR e.to_node = b.name)
           WHERE b.depth < ?
             AND instr(b.path, CASE WHEN e.from_node = b.name THEN e.to_node ELSE e.from_node END) = 0
         )
         SELECT path FROM bfs WHERE name = ? ORDER BY depth LIMIT 1`
    ).get(from, from, maxDepth, to);
    if (!rows) return { entities: [], relations: [] };
    const names = rows.path.split(",");
    const entities = this.getNodesByNames(names);
    const relations = this.getEdgesBetween(names);
    return { entities, relations };
  }
  // ---------- reasoning ----------
  createReasoningChain(chain, steps) {
    const chainEntity = {
      name: chain.name,
      entityType: "ReasoningChain",
      observations: [],
      description: chain.description,
      conclusion: chain.conclusion,
      confidenceScore: chain.confidenceScore,
      content: chain.conclusion,
      confidence: chain.confidenceScore,
      methodology: chain.methodology ?? "mixed",
      domain: chain.domain,
      tags: chain.tags,
      sourceThought: chain.sourceThought,
      alternativeConclusionsConsidered: chain.alternativeConclusionsConsidered,
      numberOfSteps: steps.length
    };
    this.createNodes([chainEntity]);
    const stepEntities = steps.map((s) => ({
      name: s.name,
      entityType: "ReasoningStep",
      observations: [],
      content: s.content,
      stepType: s.stepType,
      stepNumber: s.stepNumber,
      confidence: s.confidence,
      evidenceType: s.evidenceType,
      supportingReferences: s.supportingReferences,
      alternatives: s.alternatives,
      counterarguments: s.counterarguments,
      assumptions: s.assumptions,
      formalNotation: s.formalNotation,
      chainName: chain.name
    }));
    if (stepEntities.length) {
      this.createNodes(stepEntities);
    }
    const stepRelations = steps.map((s) => ({
      from: chain.name,
      to: s.name,
      relationType: "HAS_STEP",
      weight: 1,
      context: `Step ${s.stepNumber} of reasoning chain "${chain.name}"`
    }));
    for (let i = 1; i < steps.length; i++) {
      stepRelations.push({
        from: steps[i - 1].name,
        to: steps[i].name,
        relationType: "NEXT",
        weight: 0.8
      });
    }
    if (chain.sourceThought) {
      stepRelations.push({
        from: chain.name,
        to: chain.sourceThought,
        relationType: "DERIVED_FROM",
        weight: 0.9
      });
    }
    if (stepRelations.length) {
      this.createRelations(stepRelations);
    }
    return chainEntity;
  }
  getReasoningChain(chainName) {
    const chain = this.getNodeByName(chainName);
    if (!chain) return { entities: [], relations: [] };
    const stepRows = this.db.prepare(
      `SELECT n.* FROM edges e
         JOIN nodes n ON n.name = e.to_node
         WHERE e.from_node = ? AND e.relation_type = 'HAS_STEP'
         ORDER BY json_extract(n.properties, '$.stepNumber')`
    ).all(chainName);
    const steps = stepRows.map(rowToEntity);
    this.attachObservations(steps);
    const entities = [chain, ...steps];
    const relations = this.getEdgesBetween(entities.map((e) => e.name));
    return { entities, relations };
  }
  findReasoningChains(topics, limit = 3) {
    if (topics.length === 0) return { entities: [], relations: [] };
    const ftsQuery = buildFtsQuery(topics.join(" "));
    if (!ftsQuery) return { entities: [], relations: [] };
    const chainRows = this.db.prepare(
      `SELECT n.* FROM nodes_fts fts
         JOIN nodes n ON n.rowid = fts.rowid
         WHERE nodes_fts MATCH ?
           AND n.node_type = 'ReasoningChain'
         ORDER BY bm25(nodes_fts)
         LIMIT ?`
    ).all(ftsQuery, limit);
    const allEntities = [];
    const allRelations = [];
    for (const row of chainRows) {
      const graph = this.getReasoningChain(row.name);
      allEntities.push(...graph.entities);
      allRelations.push(...graph.relations);
    }
    const seenEntities = /* @__PURE__ */ new Map();
    for (const e of allEntities) seenEntities.set(e.name, e);
    const seenRelations = /* @__PURE__ */ new Set();
    const uniqueRelations = [];
    for (const r of allRelations) {
      const key = `${r.from}|${r.to}|${r.relationType}`;
      if (!seenRelations.has(key)) {
        seenRelations.add(key);
        uniqueRelations.push(r);
      }
    }
    return {
      entities: [...seenEntities.values()],
      relations: uniqueRelations
    };
  }
  // ---------- validation ----------
  validateProvenance(nodeName) {
    return validateProvenance(this.db, nodeName);
  }
  // ---------- private helpers ----------
  attachObservations(entities) {
    if (entities.length === 0) return;
    const names = entities.map((e) => e.name);
    const placeholders = names.map(() => "?").join(",");
    const obsRows = this.db.prepare(
      `SELECT node_name, content FROM observations WHERE node_name IN (${placeholders}) ORDER BY created_at`
    ).all(...names);
    const obsMap = /* @__PURE__ */ new Map();
    for (const o of obsRows) {
      if (!obsMap.has(o.node_name)) obsMap.set(o.node_name, []);
      obsMap.get(o.node_name).push(o.content);
    }
    for (const e of entities) {
      e.observations = obsMap.get(e.name) ?? [];
    }
  }
  getEdgesBetween(names) {
    if (names.length === 0) return [];
    const placeholders = names.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT * FROM edges
         WHERE from_node IN (${placeholders}) AND to_node IN (${placeholders})`
    ).all(...names, ...names);
    return rows.map(rowToRelation);
  }
};

// servers/mcp-engram/src/main/tools.ts
import {
  ListToolsRequestSchema,
  CallToolRequestSchema
} from "@modelcontextprotocol/sdk/types.js";

// servers/mcp-engram/src/types/index.ts
var RelationshipType = /* @__PURE__ */ ((RelationshipType2) => {
  RelationshipType2["IS_A"] = "isA";
  RelationshipType2["INSTANCE_OF"] = "instanceOf";
  RelationshipType2["SUB_CLASS_OF"] = "subClassOf";
  RelationshipType2["SUPER_CLASS_OF"] = "superClassOf";
  RelationshipType2["HAS_PART"] = "hasPart";
  RelationshipType2["PART_OF"] = "partOf";
  RelationshipType2["LOCATED_IN"] = "locatedIn";
  RelationshipType2["HAS_LOCATION"] = "hasLocation";
  RelationshipType2["CONTAINED_IN"] = "containedIn";
  RelationshipType2["CONTAINS"] = "contains";
  RelationshipType2["OCCURRED_AT"] = "occurredAt";
  RelationshipType2["HAS_TIME"] = "hasTime";
  RelationshipType2["OCCURS_ON"] = "occursOn";
  RelationshipType2["BEFORE"] = "before";
  RelationshipType2["AFTER"] = "after";
  RelationshipType2["DURING"] = "during";
  RelationshipType2["PARTICIPANT"] = "participant";
  RelationshipType2["HAS_PARTICIPANT"] = "hasParticipant";
  RelationshipType2["AGENT"] = "agent";
  RelationshipType2["HAS_AGENT"] = "hasAgent";
  RelationshipType2["PATIENT"] = "patient";
  RelationshipType2["HAS_PATIENT"] = "hasPatient";
  RelationshipType2["CAUSES"] = "causes";
  RelationshipType2["CAUSED_BY"] = "causedBy";
  RelationshipType2["INFLUENCES"] = "influences";
  RelationshipType2["INFLUENCED_BY"] = "influencedBy";
  RelationshipType2["NEXT"] = "next";
  RelationshipType2["PREVIOUS"] = "previous";
  RelationshipType2["KNOWS"] = "knows";
  RelationshipType2["FRIEND_OF"] = "friendOf";
  RelationshipType2["MEMBER_OF"] = "memberOf";
  RelationshipType2["HAS_PROPERTY"] = "hasProperty";
  RelationshipType2["PROPERTY_OF"] = "propertyOf";
  RelationshipType2["RELATED_TO"] = "relatedTo";
  RelationshipType2["ASSOCIATED_WITH"] = "associatedWith";
  RelationshipType2["EXPRESSES_EMOTION"] = "expressesEmotion";
  RelationshipType2["FEELS"] = "feels";
  RelationshipType2["EVOKES_EMOTION"] = "evokesEmotion";
  RelationshipType2["BELIEVES"] = "believes";
  RelationshipType2["SUPPORTS"] = "supports";
  RelationshipType2["CONTRADICTS"] = "contradicts";
  RelationshipType2["DERIVED_FROM"] = "derivedFrom";
  RelationshipType2["CITES"] = "cites";
  RelationshipType2["SOURCE"] = "source";
  RelationshipType2["MENTORS"] = "mentors";
  RelationshipType2["MENTORED_BY"] = "mentoredBy";
  RelationshipType2["ADMIRES"] = "admires";
  RelationshipType2["ADMIRED_BY"] = "admiredBy";
  RelationshipType2["OPPOSES"] = "opposes";
  RelationshipType2["OPPOSED_BY"] = "opposedBy";
  RelationshipType2["EXHIBITS_TRAIT"] = "exhibitsTrait";
  RelationshipType2["HAS_PERSONALITY"] = "hasPersonality";
  RelationshipType2["VALUES"] = "values";
  RelationshipType2["ADHERES_TO"] = "adheresTo";
  RelationshipType2["REJECTS"] = "rejects";
  RelationshipType2["SHAPED_BY"] = "shapedBy";
  RelationshipType2["TRANSFORMED"] = "transformed";
  RelationshipType2["STRUGGLES_WITH"] = "strugglesWith";
  RelationshipType2["LOYAL_TO"] = "loyalTo";
  RelationshipType2["HAS_COGNITIVE_STYLE"] = "hasCognitiveStyle";
  RelationshipType2["HAS_ETHICAL_FRAMEWORK"] = "hasEthicalFramework";
  RelationshipType2["EXPERIENCED"] = "experienced";
  RelationshipType2["ABOUT"] = "about";
  RelationshipType2["TRIGGERED_BY"] = "triggeredBy";
  RelationshipType2["HAS_STEP"] = "hasStep";
  RelationshipType2["USES"] = "uses";
  RelationshipType2["BASED_ON"] = "basedOn";
  RelationshipType2["RESULT_OF"] = "resultOf";
  RelationshipType2["EVALUATED_BY"] = "evaluatedBy";
  return RelationshipType2;
})(RelationshipType || {});

// servers/mcp-engram/src/main/tools.ts
function setupTools(server, storage) {
  console.error("Setting up knowledge graph tools");
  const tools = [
    {
      name: "search_nodes",
      description: "Full-text search across all nodes in the knowledge graph. Returns matching nodes ranked by relevance with their relationships.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query" },
          nodeTypes: {
            type: "array",
            items: { type: "string" },
            description: "Optional filter by node types"
          },
          limit: {
            type: "number",
            description: "Max results (default 20)"
          }
        },
        required: ["query"]
      }
    },
    {
      name: "explore_context",
      description: "Explore the knowledge graph neighborhood around one or more nodes. Uses weighted traversal to surface the most important connections.",
      inputSchema: {
        type: "object",
        properties: {
          entities: {
            type: "array",
            items: { type: "string" },
            description: "Entity node names to explore (up to 3)"
          },
          concepts: {
            type: "array",
            items: { type: "string" },
            description: "Concept node names to explore (up to 3)"
          },
          maxDepth: {
            type: "number",
            description: "Max traversal depth (default 2)"
          },
          minWeight: {
            type: "number",
            description: "Minimum edge weight to follow (default 0.0)"
          }
        }
      }
    },
    {
      name: "create_nodes",
      description: "Create or update nodes in the knowledge graph. Supports all node types: Entity, Event, Concept, Attribute, Proposition, Emotion, Agent, ScientificInsight, Law, Location, Thought, ReasoningChain, ReasoningStep, Source, EmotionalEvent.",
      inputSchema: {
        type: "object",
        properties: {
          nodes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                entityType: { type: "string" },
                observations: {
                  type: "array",
                  items: { type: "string" }
                },
                description: { type: "string" },
                subType: { type: "string" },
                confidence: { type: "number" },
                source: { type: "string" },
                statement: { type: "string" },
                content: { type: "string" },
                thoughtContent: { type: "string" },
                definition: { type: "string" },
                domain: { type: "string" },
                hypothesis: { type: "string" },
                conclusion: { type: "string" },
                stance: {
                  type: "string",
                  enum: ["support", "oppose", "uncertain", "mixed"]
                },
                sourceType: {
                  type: "string",
                  enum: [
                    "chat_message",
                    "web_page",
                    "pdf",
                    "email",
                    "transcript",
                    "document",
                    "api_payload"
                  ]
                },
                uri: { type: "string" },
                collectedAt: { type: "string" },
                contentHash: { type: "string" },
                timestamp: { type: "string" },
                valence: { type: "number" },
                arousal: { type: "number" },
                intensity: { type: "number" },
                label: { type: "string" },
                notes: { type: "string" }
              },
              required: ["name", "entityType"]
            }
          }
        },
        required: ["nodes"]
      }
    },
    {
      name: "create_relations",
      description: "Create or update relationships between nodes. Always include context describing why nodes are connected.",
      inputSchema: {
        type: "object",
        properties: {
          relations: {
            type: "array",
            items: {
              type: "object",
              properties: {
                from: { type: "string" },
                to: { type: "string" },
                relationType: { type: "string" },
                relationshipType: {
                  type: "string",
                  enum: Object.values(RelationshipType)
                },
                context: { type: "string" },
                confidenceScore: { type: "number" },
                weight: { type: "number" },
                sources: {
                  type: "array",
                  items: { type: "string" }
                }
              },
              required: ["from", "to", "relationType"]
            }
          }
        },
        required: ["relations"]
      }
    },
    {
      name: "add_sources",
      description: "Create Source nodes and optionally link them to existing nodes via DERIVED_FROM edges.",
      inputSchema: {
        type: "object",
        properties: {
          sources: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                sourceType: {
                  type: "string",
                  enum: [
                    "chat_message",
                    "web_page",
                    "pdf",
                    "email",
                    "transcript",
                    "document",
                    "api_payload"
                  ]
                },
                title: { type: "string" },
                uri: { type: "string" },
                collectedAt: { type: "string" }
              },
              required: ["name", "sourceType"]
            }
          },
          derivedFrom: {
            type: "array",
            items: {
              type: "object",
              properties: {
                nodeName: { type: "string" },
                sourceName: { type: "string" }
              },
              required: ["nodeName", "sourceName"]
            },
            description: "Link existing nodes to these sources via DERIVED_FROM"
          }
        },
        required: ["sources"]
      }
    },
    {
      name: "get_temporal_sequence",
      description: "Retrieve a chronological sequence of nodes connected by temporal relations (NEXT, BEFORE, AFTER, CAUSES, etc.).",
      inputSchema: {
        type: "object",
        properties: {
          startNodeName: { type: "string" },
          direction: {
            type: "string",
            enum: ["forward", "backward", "both"]
          },
          maxEvents: { type: "number" }
        },
        required: ["startNodeName"]
      }
    },
    {
      name: "create_reasoning_chain",
      description: "Create a structured reasoning chain with ordered steps. Each step represents a logical move (premise, inference, evidence, etc.).",
      inputSchema: {
        type: "object",
        properties: {
          chainName: { type: "string" },
          description: { type: "string" },
          conclusion: { type: "string" },
          confidenceScore: { type: "number" },
          methodology: {
            type: "string",
            enum: [
              "deductive",
              "inductive",
              "abductive",
              "analogical",
              "mixed"
            ]
          },
          domain: { type: "string" },
          sourceThought: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                content: { type: "string" },
                stepNumber: { type: "number" },
                stepType: {
                  type: "string",
                  enum: [
                    "premise",
                    "inference",
                    "evidence",
                    "counterargument",
                    "rebuttal",
                    "conclusion"
                  ]
                },
                confidence: { type: "number" },
                evidenceType: { type: "string" },
                supportingReferences: {
                  type: "array",
                  items: { type: "string" }
                },
                previousSteps: {
                  type: "array",
                  items: { type: "string" }
                }
              },
              required: [
                "name",
                "content",
                "stepNumber",
                "stepType",
                "confidence"
              ]
            }
          }
        },
        required: [
          "chainName",
          "description",
          "conclusion",
          "confidenceScore",
          "steps"
        ]
      }
    },
    {
      name: "get_reasoning_chain",
      description: "Retrieve a reasoning chain by name, or find chains related to given topics.",
      inputSchema: {
        type: "object",
        properties: {
          chainName: { type: "string" },
          entities: { type: "array", items: { type: "string" } },
          concepts: { type: "array", items: { type: "string" } },
          limit: { type: "number" }
        }
      }
    }
  ];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    if (!args) throw new Error(`No arguments provided for tool: ${name}`);
    let result;
    switch (name) {
      case "search_nodes": {
        const graph = storage.searchNodes(args.query, {
          nodeTypes: args.nodeTypes,
          limit: args.limit
        });
        result = graph;
        break;
      }
      case "explore_context": {
        const nodeNames = [];
        if (Array.isArray(args.entities))
          nodeNames.push(...args.entities.slice(0, 3));
        if (Array.isArray(args.concepts))
          nodeNames.push(...args.concepts.slice(0, 3));
        if (nodeNames.length === 0) {
          result = "No nodes specified. Provide at least one entity or concept name.";
          break;
        }
        const graph = storage.exploreContext(nodeNames, {
          maxDepth: args.maxDepth || 2,
          minWeight: args.minWeight || 0
        });
        result = graph;
        break;
      }
      case "create_nodes": {
        const created = storage.createNodes(args.nodes);
        result = {
          created: created.length,
          nodes: created.map((n) => n.name)
        };
        break;
      }
      case "create_relations": {
        const created = storage.createRelations(args.relations);
        result = { created: created.length };
        break;
      }
      case "add_sources": {
        const sources = args.sources.map(
          (s) => ({
            name: s.name,
            entityType: "Source",
            observations: [],
            sourceType: s.sourceType,
            description: s.title ?? void 0,
            uri: s.uri,
            collectedAt: s.collectedAt
          })
        );
        storage.createNodes(sources);
        if (Array.isArray(args.derivedFrom)) {
          const relations = args.derivedFrom.map((d) => ({
            from: d.nodeName,
            to: d.sourceName,
            relationType: "DERIVED_FROM",
            weight: 1
          }));
          storage.createRelations(relations);
        }
        result = { created: sources.length };
        break;
      }
      case "get_temporal_sequence": {
        const graph = storage.getTemporalSequence(
          args.startNodeName,
          {
            direction: args.direction || "both",
            maxEvents: args.maxEvents || 10
          }
        );
        result = graph;
        break;
      }
      case "create_reasoning_chain": {
        const steps = (args.steps ?? []).map((s) => ({
          name: s.name,
          content: s.content,
          stepNumber: s.stepNumber,
          stepType: s.stepType,
          confidence: s.confidence,
          evidenceType: s.evidenceType,
          supportingReferences: s.supportingReferences,
          previousSteps: s.previousSteps
        }));
        const chain = storage.createReasoningChain(
          {
            name: args.chainName,
            description: args.description,
            conclusion: args.conclusion,
            confidenceScore: args.confidenceScore,
            methodology: args.methodology ?? "mixed",
            domain: args.domain,
            sourceThought: args.sourceThought,
            tags: args.tags
          },
          steps
        );
        result = {
          success: true,
          message: `Created reasoning chain "${chain.name}"`,
          chainName: chain.name
        };
        break;
      }
      case "get_reasoning_chain": {
        if (args.chainName) {
          result = storage.getReasoningChain(args.chainName);
        } else {
          const topics = [
            ...args.entities ?? [],
            ...args.concepts ?? []
          ];
          if (topics.length === 0) {
            result = "Provide chainName, entities, or concepts to find reasoning chains.";
            break;
          }
          result = storage.findReasoningChains(
            topics,
            args.limit ?? 3
          );
        }
        break;
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
    return {
      content: [
        {
          type: "text",
          text: typeof result === "string" ? result : JSON.stringify(result, null, 2)
        }
      ]
    };
  });
  console.error("All tools have been registered successfully");
}

// servers/mcp-engram/src/main/prompts.ts
var SYSTEM_PROMPT = `You are interacting with a SQLite-backed knowledge graph that stores entities, events, concepts, propositions, emotions, scientific insights, laws, thoughts, reasoning chains, sources, and more.

TOOL USAGE WORKFLOW:
1. Start with \`search_nodes\` to find existing nodes relevant to the conversation.
2. Use \`explore_context\` to traverse the graph neighborhood around specific nodes.
3. Use \`create_nodes\` to add new information. Always create Source nodes for provenance.
4. Use \`create_relations\` to connect new nodes to existing ones. Include context and weight.
5. Use \`add_sources\` to record where information came from. Link nodes via DERIVED_FROM.
6. Use \`create_reasoning_chain\` to capture structured multi-step reasoning.
7. Use \`get_reasoning_chain\` to retrieve and examine reasoning chains.
8. Use \`get_temporal_sequence\` to explore chronological event sequences.

NODE TYPES (15):
Entity, Event, Concept, Attribute, Proposition, Emotion, Agent, ScientificInsight, Law, Location, Thought, ReasoningChain, ReasoningStep, Source, EmotionalEvent

PROVENANCE: Always create Source nodes for new information and link them with DERIVED_FROM relations.

RELATIONS: Use active-voice verbs, include context (30-50 words), weight (0.0-1.0), and confidence scores.`;
var TOOL_PROMPTS = {
  search_nodes: "Search the knowledge graph using full-text search. Results are ranked by relevance. Use nodeTypes filter to narrow results.",
  explore_context: "Decompose topics into entities and concepts. Explore their neighborhoods to discover connections. Present results naturally without mentioning graph internals.",
  create_nodes: "Create nodes with complete attributes. Use confidence scores. Nodes below 0.5 confidence are flagged as candidates. Always pair with create_relations and add_sources.",
  create_relations: "Create meaningful relationships with context, weight, and confidence. Use active-voice verbs. Standard types: IS_A, HAS_PART, CAUSES, DERIVED_FROM, HAS_STEP, etc.",
  add_sources: "Record provenance by creating Source nodes (chat_message, web_page, pdf, email, transcript, document, api_payload) and linking them to content nodes via DERIVED_FROM.",
  create_reasoning_chain: "Build structured reasoning with ordered steps. Each step has a type (premise, inference, evidence, counterargument, rebuttal, conclusion) and confidence score.",
  get_reasoning_chain: "Retrieve reasoning chains by name or by topic search. Present the methodology, steps in order, and overall confidence.",
  get_temporal_sequence: "Follow temporal relations (NEXT, BEFORE, AFTER, CAUSES) to build chronological sequences. Specify direction: forward, backward, or both."
};

// servers/mcp-engram/src/main/index.ts
async function main() {
  console.error("Starting mcp-engram server...");
  const dbPath = process.env.MCP_ENGRAM_DB_PATH ?? path2.join(os.homedir(), ".mcp-engram", "knowledge.db");
  const storage = new SqliteBackend(dbPath);
  storage.initialize();
  console.error(`Database opened at ${dbPath}`);
  const server = new Server(
    { name: "mcp-engram", version: "2.0.0" },
    { capabilities: { tools: {}, prompts: {} } }
  );
  setupTools(server, storage);
  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const promptName = request.params.name || "system";
    const promptContent = TOOL_PROMPTS[promptName] || SYSTEM_PROMPT;
    return {
      messages: [
        { role: "system", content: { type: "text", text: promptContent } }
      ]
    };
  });
  process.on("SIGINT", () => {
    storage.close();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    storage.close();
    process.exit(0);
  });
  const transport = new StdioServerTransport();
  console.error("Starting server...");
  await server.connect(transport);
  console.error("Server started!");
}
main().catch((error) => {
  console.error("Error in main:", error);
  process.exit(1);
});
