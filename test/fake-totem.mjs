// Fake `totem start`: an MCP stdio server with the WHOOP tools and catalog resource hevy2whoop uses.
// State (existing activities, valid exercise IDs, failure mode) and the call log live in FAKE_TOTEM_STATE.
import fs from 'node:fs';

const stateFile = process.env.FAKE_TOTEM_STATE;
const load = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = state => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

const state = load();
state.started = (state.started || 0) + 1;
state.pids = [...(state.pids || []), process.pid];
save(state);

let cachedActivities;

const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const text = (value, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) });

function callTool(name, args) {
  const current = load();
  current.calls.push({ name, arguments: args });
  let result;
  if (current.mode === 'expired') {
    result = text({ error: 'WHOOP API 401 Unauthorized' }, true);
  } else if (name === 'whoop_workouts') {
    if (current.mode.startsWith('conflict_')) cachedActivities ??= [...current.activities];
    const listed = (cachedActivities ?? current.activities).filter(a => a.start.slice(0, 10) >= args.start_date && a.start.slice(0, 10) <= args.end_date);
    result = text({
      count: listed.length,
      columns: ['activity_id', 'type', 'internal_name', 'start', 'min', 'status', 'strain'],
      rows: listed.map(a => [a.id, 'CARDIO', a.sport_name, a.start, Math.round((new Date(a.end) - new Date(a.start)) / 60000), 'COMPLETE', null]),
    });
  } else if (name === 'whoop_lift_sessions') {
    const match = current.activities.find(a => a.id === args.activity_id);
    if (match?.has_sets) {
      result = text({
        from: match.start.slice(0, 10),
        to: match.start.slice(0, 10),
        unit: 'kg',
        exercise_cols: ['id', 'sets', 'top', 'volume', 'medal'],
        sessions: [{ id: match.id, sport: match.sport_name, start: match.start, end: match.end, exercises: [['BENCHPRESS_BARBELL', '8/6', [80, 8], 1120, null]] }],
        more: false,
      });
    } else {
      result = text({ from: '2026-10-30', to: '2026-10-30', more: false, warnings: ['This activity has no Strength Trainer sets.'] });
    }
  } else if (name === 'whoop_lift_log') {
    if (!args.unit) { result = text({ error: 'Say which unit the weights are in' }, true); save(current); return result; }
    const unknown = args.exercises.map(e => e.exercise_id).filter(id => !current.validIds.includes(id));
    if (unknown.length) result = text({ error: 'Unknown exercise IDs', unknown_exercises: unknown }, true);
    else if (current.failNames.includes(args.name)) result = text({ error: 'WHOOP API 500 Internal Server Error' }, true);
    else if (!args.confirm) result = text({ preview: true });
    else if (current.mode.startsWith('conflict_')) {
      if (current.mode !== 'conflict_missing') current.activities.push({
        id: 'concurrent-activity',
        sport_name: current.mode === 'conflict_other_sport' ? 'running' : 'weightlifting_msk',
        start: args.start, end: args.end,
      });
      result = text({ error: 'Whoop API error 409 on /weightlifting-service/v2/weightlifting-workout/activity' }, true);
    } else {
      const id = `activity-${current.activities.length + 1}`;
      current.activities.push({ id, sport_name: 'weightlifting_msk', start: args.start, end: args.end });
      result = current.mode === 'lost_receipt' ? text({error: 'Response lost after acceptance'}, true) : text({ logged: true, activity_id: id });
    }
  } else {
    result = text({ error: `Unknown tool ${name}` }, true);
  }
  save(current);
  return result;
}

let buffer = '';
process.stdin.on('data', chunk => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const message = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    if (message.method === 'initialize') reply(message.id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-totem', version: '0' } });
    else if (message.method === 'resources/read') {
      const current = load();
      const catalog = { columns: ['exercise_id', 'name', 'volume_input_format'], rows: current.validIds.map(id => [id, `Name of ${id}`, 'WEIGHT']) };
      reply(message.id, { contents: [{ uri: message.params.uri, mimeType: 'application/json', text: JSON.stringify(catalog) }] });
    } else if (message.method === 'tools/call') reply(message.id, callTool(message.params.name, message.params.arguments));
  }
});
