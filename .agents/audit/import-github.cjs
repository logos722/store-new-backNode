// Explicit, resumable import. Default is read-only; publication requires --apply.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { issueBody, render } = require('./render-backlog.cjs');
const metadata = JSON.parse(fs.readFileSync(path.join(__dirname, 'backlog.json'), 'utf8'));
const indexPath = path.join(__dirname, 'github-import.json');
const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
const apply = process.argv.includes('--apply');
const verifyOnly = process.argv.includes('--verify');
const owner = 'logos722', number = '2';
function gh(args, input) {
  return JSON.parse(execFileSync('gh', args, {
    input: input === undefined ? undefined : JSON.stringify(input),
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'], timeout: 60000,
  }));
}
function graphql(query, variables = {}) {
  const result = gh(['api', 'graphql', '--input', '-'], { query, variables });
  if (result.errors?.length) throw new Error(JSON.stringify(result.errors));
  return result.data;
}
function projectItems() {
  const result = [];
  let cursor = null;
  do {
    const data = graphql(`query($cursor:String){user(login:"logos722"){projectV2(number:2){items(first:100,after:$cursor){
      nodes{id content{... on Issue{id number title url repository{nameWithOwner}}}
        priority:fieldValueByName(name:"Audit priority"){... on ProjectV2ItemFieldSingleSelectValue{name}}
        status:fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{name}}}
      pageInfo{hasNextPage endCursor}}}}}`, { cursor });
    const page = data.user.projectV2.items;
    result.push(...page.nodes);
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return result;
}
function save() { fs.writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n'); }
function main() {
  const project = gh(['project', 'view', number, '--owner', owner, '--format', 'json']);
  if (project.url !== metadata.project) throw new Error('Unexpected project destination');
  const issues = gh(['api', '--paginate', '--slurp', `repos/${metadata.repository}/issues?state=all&per_page=100`]).flat().filter(i => !i.pull_request);
  const before = projectItems();
  const beforePath = path.join(__dirname, 'project-before.json');
  if (apply && !fs.existsSync(beforePath)) fs.writeFileSync(beforePath, JSON.stringify({ projectId: project.id, items: before }, null, 2) + '\n');
  let fields = gh(['project', 'field-list', number, '--owner', owner, '--format', 'json']).fields;
  let priority = fields.find(f => f.name === 'Audit priority');
  if (!apply && !verifyOnly) {
    console.log(JSON.stringify({ readOnly: true, tasks: metadata.tasks.length, projectId: project.id, existingItems: before.length, priorityFieldExists: !!priority }));
    return;
  }
  if (!priority && apply) {
    gh(['project', 'field-create', number, '--owner', owner, '--name', 'Audit priority', '--data-type', 'SINGLE_SELECT', '--single-select-options', 'critical,major,normal,minor', '--format', 'json']);
    fields = gh(['project', 'field-list', number, '--owner', owner, '--format', 'json']).fields;
    priority = fields.find(f => f.name === 'Audit priority');
  }
  if (!priority || ['critical','major','normal','minor'].some(name => !priority.options?.some(o => o.name === name))) throw new Error('Audit priority schema is incompatible');
  const status = fields.find(f => f.name === 'Status');
  const backlog = status?.options?.find(o => o.name === 'Backlog');
  const size = fields.find(f => f.name === 'Size');
  function set(itemId, fieldId, optionId) {
    gh(['project', 'item-edit', '--project-id', project.id, '--id', itemId, '--field-id', fieldId, '--single-select-option-id', optionId, '--format', 'json']);
  }
  if (apply) for (const task of metadata.tasks) {
    const marker = `<!-- store-new-backend-audit:${metadata.date}:${task.id} -->`;
    const matches = issues.filter(i => i.body?.includes(marker));
    if (matches.length > 1) throw new Error(`Duplicate issue marker ${task.id}; resolve manually`);
    let issue = matches[0];
    if (!issue) {
      issue = gh(['api', `repos/${metadata.repository}/issues`, '--method', 'POST', '--input', '-'], {
        title: `[${task.id}] [${task.priority}] ${task.title}`, body: issueBody(task, metadata),
      });
      issues.push(issue);
    }
    let entry = index.items.find(i => i.auditId === task.id);
    if (entry && entry.issueUrl !== issue.html_url) throw new Error(`Index mismatch for ${task.id}`);
    if (!entry) {
      entry = { auditId: task.id, priority: task.priority, issueNumber: issue.number, issueUrl: issue.html_url, issueNodeId: issue.node_id, projectItemId: null };
      index.items.push(entry);
    }
    save(); // Persist the issue before attempting project writes.
    const existing = before.find(i => i.content?.url === issue.html_url);
    const item = existing || gh(['project', 'item-add', number, '--owner', owner, '--url', issue.html_url, '--format', 'json']);
    entry.projectItemId = item.id;
    save();
    if (existing?.priority?.name && existing.priority.name !== task.priority) throw new Error(`Existing priority differs for ${task.id}; preserved`);
    if (!existing?.priority?.name) set(item.id, priority.id, priority.options.find(o => o.name === task.priority).id);
    if (!existing && backlog) set(item.id, status.id, backlog.id);
    const sizeOption = size?.options?.find(o => o.name === task.size);
    if (!existing && sizeOption) set(item.id, size.id, sizeOption.id);
    console.log(`${task.id}: ${issue.html_url} -> Project #2 (${task.priority})`);
  }
  const after = projectItems();
  for (const task of metadata.tasks) {
    const entry = index.items.find(i => i.auditId === task.id);
    const item = after.find(i => i.content?.url === entry?.issueUrl);
    if (!item || item.id !== entry.projectItemId || item.priority?.name !== task.priority || item.content.repository.nameWithOwner !== metadata.repository) throw new Error(`Verification failed: ${task.id}`);
    const issue = issues.find(i => i.html_url === entry.issueUrl);
    if (!issue?.body?.includes(`<!-- store-new-backend-audit:${metadata.date}:${task.id} -->`)) throw new Error(`Issue body verification failed: ${task.id}`);
  }
  // Only compare original items; do not modify their status or priority.
  for (const old of before.filter(i => !index.items.some(e => e.projectItemId === i.id))) {
    const current = after.find(i => i.id === old.id);
    if (!current || JSON.stringify(current) !== JSON.stringify(old)) throw new Error(`Original project item changed: ${old.id}`);
  }
  index.projectId = project.id;
  index.priorityFieldId = priority.id;
  index.verifiedAt = new Date().toISOString();
  save();
  render();
  fs.writeFileSync(path.join(__dirname, 'project-verification.json'), JSON.stringify({ projectId: project.id, verifiedAt: index.verifiedAt,
    auditItems: after.filter(i => index.items.some(e => e.projectItemId === i.id)), originalItemsUnchanged: true }, null, 2) + '\n');
  console.log(`Verified ${metadata.tasks.length} issues, membership and priorities; original items preserved.`);
}
try { main(); } catch (error) {
  console.error(error.stderr?.toString() || error.message);
  process.exitCode = 1;
}
