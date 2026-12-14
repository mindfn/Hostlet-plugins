export const SCHEMA = `
  CREATE TABLE items (
    id TEXT PRIMARY KEY, family TEXT NOT NULL, kind TEXT NOT NULL, topic_id TEXT,
    state TEXT NOT NULL, created_at REAL NOT NULL, fingerprint TEXT NOT NULL, doc TEXT NOT NULL, parts INTEGER NOT NULL
  );
  CREATE INDEX items_topic ON items(topic_id);
  CREATE TABLE passages (
    id INTEGER PRIMARY KEY, item TEXT NOT NULL REFERENCES items ON DELETE CASCADE, heading TEXT NOT NULL,
    start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, body TEXT NOT NULL, tokens TEXT NOT NULL
  );
  CREATE INDEX passages_item ON passages(item);
  CREATE VIRTUAL TABLE words USING fts5(
    title, tree_meta, digest, body, tokenize="unicode61 remove_diacritics 0 tokenchars '_./-'"
  );
  CREATE VIRTUAL TABLE vocabulary USING fts5vocab(words, 'row');
  CREATE TRIGGER passages_delete AFTER DELETE ON passages BEGIN
    DELETE FROM words WHERE rowid = old.id;
  END;
  CREATE TABLE seeds (
    item TEXT NOT NULL REFERENCES items ON DELETE CASCADE, id TEXT NOT NULL,
    type TEXT NOT NULL, name TEXT NOT NULL, alias TEXT, variants INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (item, id)
  ) WITHOUT ROWID;
  CREATE INDEX seed_sources ON seeds(id);
  CREATE TABLE facts (snapshot TEXT NOT NULL);

  -- Keep references even when their target is absent. A target arriving later activates just its inbound links.
  CREATE TABLE relations (
    source TEXT NOT NULL REFERENCES items ON DELETE CASCADE, target TEXT NOT NULL,
    kind TEXT NOT NULL, visible INTEGER NOT NULL, PRIMARY KEY (source, target, kind)
  ) WITHOUT ROWID;
  CREATE INDEX relations_target ON relations(target);
  CREATE TRIGGER arrive AFTER INSERT ON items WHEN new.family='corpus' BEGIN
    UPDATE relations SET visible=1 WHERE target=new.id AND visible=0;
  END;
  CREATE TRIGGER depart AFTER DELETE ON items WHEN old.family='corpus' BEGIN
    UPDATE relations SET visible=0 WHERE target=old.id AND visible=1;
  END;

  -- Clowder evidence-schema-v84: readers pick the newest of the document and entity heads.
  CREATE TABLE memory_source_revision (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);
  INSERT INTO memory_source_revision VALUES (1,0);
  CREATE TABLE entity_mention_generations (
    generation INTEGER PRIMARY KEY AUTOINCREMENT, owner_pid INTEGER NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('staging','published')), scopes_json TEXT NOT NULL
  );
  CREATE TABLE entity_mention_entity_heads (entity TEXT PRIMARY KEY, generation INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE entity_mention_doc_heads (item TEXT PRIMARY KEY, generation INTEGER NOT NULL) WITHOUT ROWID;
  CREATE INDEX entity_generation ON entity_mention_entity_heads(generation);
  CREATE INDEX doc_generation ON entity_mention_doc_heads(generation);
  CREATE TABLE entity_mention_rows (
    generation INTEGER NOT NULL, entity TEXT NOT NULL, item TEXT NOT NULL REFERENCES items ON DELETE CASCADE,
    passage INTEGER NOT NULL, first_hit INTEGER NOT NULL, PRIMARY KEY (generation,entity,item,passage)
  );
  CREATE INDEX mentions_by_entity ON entity_mention_rows(entity,generation);
  CREATE INDEX mentions_by_doc ON entity_mention_rows(item,generation);
  CREATE VIEW entity_mentions AS
    SELECT m.entity,m.item,m.passage,m.first_hit FROM entity_mention_rows m
    LEFT JOIN entity_mention_entity_heads e ON e.entity=m.entity
    LEFT JOIN entity_mention_doc_heads d ON d.item=m.item
    WHERE m.generation=max(coalesce(e.generation,0),coalesce(d.generation,0));
  CREATE VIEW edges AS
    SELECT source,target,kind FROM relations WHERE visible=1 UNION ALL
    SELECT item,entity,'mentions' FROM entity_mentions WHERE first_hit=1;

  -- Vector projection (adapted from Clowder VectorStore / memory-embed). Unit-normalized Float32Array BLOBs.
  CREATE TABLE item_vectors (
    item TEXT PRIMARY KEY REFERENCES items ON DELETE CASCADE,
    model TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    dim INTEGER NOT NULL,
    vector BLOB NOT NULL
  );
  CREATE INDEX item_vectors_model ON item_vectors(model);

  CREATE TABLE counts (key TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;
  INSERT INTO counts VALUES ('documents',0),('passages',0),('mentions',0),('about',0),
    ('parent',0),('thread',0),('chat_link',0),('topic_ref',0);
  CREATE TRIGGER item_parts AFTER UPDATE OF parts ON items WHEN new.family='corpus' BEGIN
    UPDATE counts SET n=n+new.parts-old.parts WHERE key='passages';
  END;
  CREATE TRIGGER link_visibility AFTER UPDATE OF visible ON relations BEGIN
    UPDATE counts SET n=n+new.visible-old.visible WHERE key=new.kind;
  END;
  ${(['INSERT', 'DELETE'] as const).map((action) => {
    const [row, sign] = action === 'INSERT' ? ['new', '+'] : ['old', '-'];
    return `
      CREATE TRIGGER item_${action} AFTER ${action} ON items WHEN ${row}.family='corpus' BEGIN
        UPDATE counts SET n=n${sign}1 WHERE key='documents';
        UPDATE counts SET n=n${sign}${row}.parts WHERE key='passages';
      END;
      CREATE TRIGGER relation_${action} AFTER ${action} ON relations WHEN ${row}.visible=1 BEGIN
        UPDATE counts SET n=n${sign}1 WHERE key=${row}.kind;
      END;
    `;
  }).join('')}
`;
