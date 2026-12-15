const { literal } = require('./pg');
const { createHash } = require('node:crypto');

// pg_dump emits qualified relation and routine names with search_path empty.
// Keep SQL string arguments opaque, including semicolons and quoted names.
const id = /(?:"(?:[^"]|"")*"|[\p{L}_][\p{L}\p{N}_$]*)/u.source;
const create = new RegExp(String.raw`^CREATE (?:CONSTRAINT )?TRIGGER (${id}) [\s\S]+? ON (${id})\.(${id}) [\s\S]*?EXECUTE (?:FUNCTION|PROCEDURE) (${id})\.(${id})\((?:[^')]|'(?:[^']|'')*')*\)`, 'u');
const unquote = s => s.startsWith('"') ? s.slice(1,-1).replaceAll('""','"') : s.toLowerCase();
function inventory(sections, app) {
  const triggers = new Map();
  for (const s of sections.filter(s=>s.type==='TRIGGER')) {
    const m = create.exec(s.sql);
    if (!m || s.sql[m[0].length] !== ';') throw Error('Unsupported trigger definition');
    const [name,schema,table,routineSchema,routine] = m.slice(1).map(unquote);
    if (schema !== s.schema) throw Error('Ambiguous trigger schema');
    if (!app(schema) && !app(routineSchema)) continue;
    const tail = s.sql.slice(m[0].length+1);
    const mode = tail.match(/\b(DISABLE|ENABLE REPLICA|ENABLE ALWAYS|ENABLE) TRIGGER /)?.[1];
    const state = ({DISABLE:'D','ENABLE ALWAYS':'A','ENABLE REPLICA':'R',ENABLE:'O'})[mode] || 'O';
    triggers.set(s,{schema,table,name,routineSchema,routine,state,definition:m[0]});
  }
  return triggers;
}

const catalog = `SELECT n.nspname AS schema,c.relname AS "table",t.tgname AS name,
  f.nspname AS "routineSchema",p.proname AS routine,t.tgenabled AS state,
  pg_get_triggerdef(t.oid) AS definition
  FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
  JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace f ON f.oid=p.pronamespace
  WHERE NOT t.tgisinternal AND NOT EXISTS (
    SELECT FROM pg_depend d WHERE d.classid='pg_trigger'::regclass AND d.objid=t.oid AND d.deptype='e')`;
function catalogSql(managed) {
  const custom = alias => alias+".nspname !~ '^pg_' AND "+alias+".nspname NOT IN ("+[...managed].map(literal).join(',')+")";
  return catalog+' AND (('+custom('n')+') OR ('+custom('f')+'))';
}
function digest(rows) {
  const items = rows.map(({schema,table,name,routineSchema,routine,state,definition})=>
    JSON.stringify([schema,table,name,routineSchema,routine,state,definition])).sort();
  return createHash('sha256').update(JSON.stringify(items)).digest('hex');
}
function verify(triggers,managed) {
  const expected = literal(JSON.stringify([...triggers.values()]));
  return `DO $smoonb_triggers$ BEGIN
    IF EXISTS (WITH expected AS (SELECT value FROM jsonb_array_elements(${expected}::jsonb)),
        actual AS (SELECT to_jsonb(r) FROM (${catalogSql(managed)}) r)
      (TABLE expected EXCEPT ALL TABLE actual) UNION ALL (TABLE actual EXCEPT ALL TABLE expected))
    THEN RAISE EXCEPTION USING ERRCODE='SM001', MESSAGE='Trigger verification failed'; END IF;
  END $smoonb_triggers$;`;
}
module.exports = {inventory,verify,digest,catalogSql};
