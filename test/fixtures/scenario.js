// Synthetic validation scenario (see NEXUS_INTELLIGENCE_VALIDATION.md). Loaded through the public API only.
async function loadScenario(call) {
  const S = {};
  const ok = async (p) => { const r = await p; if (r.status >= 300) throw new Error(`HTTP ${r.status}: ${JSON.stringify(r.body)}`); return r.body; };
  S.project = await ok(call('POST', '/projects', { name: 'MarkeTrax', description: 'Real estate intelligence platform' }));
  const pid = S.project.id;
  S.notes = [];
  for (const body of [
    'Raw crawling observations should be preserved.',
    'Normalized records should be separate from raw observations.',
    'Multiple websites can advertise the same physical property.',
    'Price history is important and should be retained.',
    'A future matching mechanism will identify identical properties.',
  ]) S.notes.push(await ok(call('POST', '/notes', { title: body.replace(/\.$/, ''), body, project_id: pid })));
  S.extra = await ok(call('POST', '/notes', { title: 'Status', body: 'The matching mechanism is still unresolved. The project has several other active technical priorities.', project_id: pid }));
  S.decisions = [];
  for (const t of ['Preserve all original observations', 'Maintain a separate matched-entity layer', 'Retain price history'])
    S.decisions.push(await ok(call('POST', '/decisions', { title: t, outcome: t + '.', status: 'decided', project_id: pid })));
  // Stated as a fact, not a choice: recorded as an open decision with the statement as context (no outcome was given).
  S.decisions.push(await ok(call('POST', '/decisions', { title: 'Matching logic has not yet been implemented', context: 'Matching logic has not yet been implemented.', project_id: pid })));
  S.tasks = [];
  for (const t of ['Design a matching mechanism', 'Validate the crawling data against source websites', 'Investigate database architecture', 'Document the data lifecycle'])
    S.tasks.push(await ok(call('POST', '/tasks', { title: t, project_id: pid })));
  // Decoys: same words, different meaning / different project.
  S.decoyProject = await ok(call('POST', '/projects', { name: 'Website redesign', description: 'Marketing site refresh' }));
  S.decoyDecision = await ok(call('POST', '/decisions', { title: 'Use matching button styles across pages', outcome: 'Yes.', status: 'decided', project_id: S.decoyProject.id }));
  S.decoyNote = await ok(call('POST', '/notes', { title: 'Palette', body: 'Color matching for the brand palette is not yet implemented.', project_id: S.decoyProject.id }));
  S.decoyTask = await ok(call('POST', '/tasks', { title: 'Implement login page', project_id: S.decoyProject.id }));
  return S;
}
module.exports = { loadScenario };
