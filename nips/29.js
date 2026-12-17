// ZION-owned NIP-29 group event templates, parsers, and validation.
import { decode } from 'zion/nip19';
import { fetchRelayInformation } from 'zion/nip11';

export const GroupAdminPermission = Object.freeze({
  AddUser: 'add-user', EditMetadata: 'edit-metadata', DeleteEvent: 'delete-event',
  RemoveUser: 'remove-user', AddPermission: 'add-permission', RemovePermission: 'remove-permission',
  EditGroupStatus: 'edit-group-status', PutUser: 'put-user', CreateGroup: 'create-group',
  DeleteGroup: 'delete-group', CreateInvite: 'create-invite', UpdatePinList: 'update-pin-list'
});
const groupId = group => typeof group === 'string' ? group : group?.id || group?.metadata?.id;
const tagsByName = event => new Map(event.tags.map(tag => [tag[0], tag.slice(1)]));
const eventShape = event => event && Number.isInteger(event.kind) && Array.isArray(event.tags) && event.tags.every(tag => Array.isArray(tag) && tag.every(value => typeof value === 'string'));
const tagged = (event, key) => event.tags.filter(tag => tag[0] === key);
const base = (kind, id, tags = [], content = '') => ({ kind, created_at: Math.floor(Date.now()/1000), content, tags: [['h', id], ...tags] });

export function generateGroupMetadataEventTemplate(group) {
  const metadata = group?.metadata || group || {};
  const id = groupId(group);
  if (!id) throw new TypeError('NIP-29 group id is required');
  const tags = [['d', id]];
  for (const key of ['name','picture','banner','about']) if (metadata[key]) tags.push([key, metadata[key]]);
  for (const [key, enabled] of [['private',metadata.isPrivate],['restricted',metadata.isRestricted],['hidden',metadata.isHidden],['closed',metadata.isClosed],['livekit',metadata.hasLiveKit]]) if (enabled) tags.push([key]);
  if (metadata.supportedKinds?.length) tags.push(['supported_kinds', ...metadata.supportedKinds.map(String)]);
  if (metadata.parent) tags.push(['parent', metadata.parent]);
  for (const child of metadata.children || []) tags.push(['child', child]);
  return { kind: 39000, created_at: Math.floor(Date.now()/1000), content: '', tags };
}
export function validateGroupMetadataEvent(event) { return eventShape(event) && event.kind === 39000 && !!tagged(event,'d')[0]?.[1]; }
export function parseGroupMetadataEvent(event) {
  if (!validateGroupMetadataEvent(event)) throw new Error('invalid group metadata event');
  const tags = tagsByName(event), get = key => tags.get(key)?.[0];
  const metadata = { id: get('d') || '', pubkey: event.pubkey };
  for (const key of ['name','picture','banner','about','parent']) if (get(key) !== undefined) metadata[key] = get(key);
  for (const [key, prop] of [['private','isPrivate'],['restricted','isRestricted'],['hidden','isHidden'],['closed','isClosed'],['livekit','hasLiveKit']]) if (tags.has(key)) metadata[prop] = true;
  const supportedKinds = event.tags.filter(tag=>tag[0]==='supported_kinds').flatMap(([, ...values])=>values);
  const children = tagged(event,'child').map(tag=>tag[1]);
  if (supportedKinds.length) metadata.supportedKinds=supportedKinds;
  if (children.length) metadata.children=children;
  return metadata;
}
const replaceable = (kind,id,tags=[]) => ({kind,created_at:Math.floor(Date.now()/1000),content:'',tags:[['d',id],...tags]});
export function generateGroupAdminsEventTemplate(group, admins = []) { return replaceable(39001, groupId(group), admins.map(item => ['p', item.pubkey, item.label || '', ...(item.permissions || [])])); }
export function validateGroupAdminsEvent(event) { return eventShape(event) && event.kind === 39001 && !!tagged(event,'d')[0]?.[1] && tagged(event,'p').every(tag=>tag.slice(3).every(permission=>Object.values(GroupAdminPermission).includes(permission))); }
export function parseGroupAdminsEvent(event) { if(!validateGroupAdminsEvent(event)) throw new Error('invalid group admins event'); return tagged(event,'p').map(([,pubkey,label,...permissions])=>({pubkey,label,permissions})); }
export function generateGroupMembersEventTemplate(group, members = []) { return replaceable(39002, groupId(group), members.map(item => ['p', item.pubkey, item.label || ''])); }
export function validateGroupMembersEvent(event) { return eventShape(event) && event.kind === 39002 && !!tagged(event,'d')[0]?.[1]; }
export function parseGroupMembersEvent(event) { if(!validateGroupMembersEvent(event)) throw new Error('invalid group members event'); return tagged(event,'p').map(([,pubkey,label])=>({pubkey,label})); }
export function generateGroupRolesEventTemplate(group, roles = []) { return replaceable(39003, groupId(group), roles.map(role => ['role', role.name, ...(role.description ? [role.description] : [])])); }
export function validateGroupRolesEvent(event) { return eventShape(event) && event.kind === 39003 && !!tagged(event,'d')[0]?.[1]; }
export function parseGroupRolesEvent(event) { if(!validateGroupRolesEvent(event)) throw new Error('invalid group roles event'); return tagged(event,'role').map(([,name,description])=>({name,description})); }
export function generateGroupLivekitParticipantsEventTemplate(group, participants = []) { return replaceable(39004, groupId(group), participants.map(pubkey=>['participant',pubkey])); }
export function validateGroupLivekitParticipantsEvent(event) { return eventShape(event) && event.kind === 39004 && !!tagged(event,'d')[0]?.[1]; }
export function parseGroupLivekitParticipantsEvent(event) { if(!validateGroupLivekitParticipantsEvent(event)) throw new Error('invalid group participants event'); return tagged(event,'participant').map(([,pubkey])=>pubkey); }
export function generateGroupPinnedEventsEventTemplate(group, pins = []) { return replaceable(39005, groupId(group), pins.map(pin=>[pin.type,pin.value])); }
export function validateGroupPinnedEventsEvent(event) { return eventShape(event) && event.kind === 39005 && !!tagged(event,'d')[0]?.[1]; }
export function parseGroupPinnedEventsEvent(event) { if(!validateGroupPinnedEventsEvent(event)) throw new Error('invalid group pinned events event'); return event.tags.filter(tag=>tag[0]==='e'||tag[0]==='a').map(([type,value])=>({type,value})); }
export const fetchGroupMetadataEvent = params => fetchGroupEvent(params,39000,'metadata');
export const fetchGroupAdminsEvent = params => fetchGroupEvent(params,39001,'admins');
export const fetchGroupMembersEvent = params => fetchGroupEvent(params,39002,'members');
export const fetchGroupRolesEvent = params => fetchGroupEvent(params,39003,'roles');
export const fetchGroupLivekitParticipantsEvent = params => fetchGroupEvent(params,39004,'livekit participants');
export const fetchGroupPinnedEventsEvent = params => fetchGroupEvent(params,39005,'pinned events');
async function fetchGroupEvent({pool,groupReference,relayInformation,normalizedRelayURL}, kind, name) { normalizedRelayURL ||= getNormalizedRelayURLByGroupReference(groupReference); relayInformation ||= await fetchRelayInformationByGroupReference(groupReference); const event=await pool.get([normalizedRelayURL],{kinds:[kind],authors:[relayInformation.pubkey],'#d':[groupReference.id]}); if(!event) throw new Error(`${name} for group '${groupReference.id}' not found on ${normalizedRelayURL}`); return event; }
export function encodeGroupReference(reference) { return `${String(reference.host).replace(/^(https?:\/\/|wss?:\/\/)/,'')}'${reference.id}`; }
export function parseGroupCode(code) { if(typeof code!=='string') return null; if(code.includes("'")){const [host,id,...extra]=code.split("'"); return host&&id&&!extra.length?{host,id}:null;} try { const decoded=decode(code); if(decoded.type!=='naddr'||decoded.data.kind!==39000||!decoded.data.relays.length) return null; return {host:decoded.data.relays[0].replace(/^(wss?:\/\/)/,''),id:decoded.data.identifier}; } catch { return null; } }
export function getNormalizedRelayURLByGroupReference(reference) { const host=reference?.host; if(!host) throw new TypeError('Missing group relay host'); const url=new URL(host.includes('://')?host:`wss://${host}`); url.protocol=url.protocol==='https:'?'wss:':url.protocol==='http:'?'ws:':url.protocol; url.pathname=url.pathname.replace(/\/+$/,''); url.searchParams.sort(); url.hash=''; return url.toString().replace(/\/$/,''); }
export async function fetchRelayInformationByGroupReference(reference) { return fetchRelayInformation(getNormalizedRelayURLByGroupReference(reference)); }
export function generateGroupJoinRequestEventTemplate(groupIdValue, inviteCode, reason='', previous) { return {kind:9021,created_at:Math.floor(Date.now()/1000),content:reason||'',tags:[['h',groupIdValue],...(inviteCode?[['code',inviteCode]]:[]),...(previous?.length?[['previous',...previous]]:[])]}; }
export function generateGroupLeaveRequestEventTemplate(groupIdValue, reason='', previous) { return {kind:9022,created_at:Math.floor(Date.now()/1000),content:reason||'',tags:[['h',groupIdValue],...(previous?.length?[['previous',...previous]]:[])]}; }
const moderation=(kind,id,content='',tags=[],previous)=>({kind,created_at:Math.floor(Date.now()/1000),content:content||'',tags:[['h',id],...tags,...(previous?.length?[['previous',...previous]]:[])]});
export const generatePutUserEventTemplate=(id,pubkey,roles=[],reason='',previous)=>moderation(9000,id,reason,[['p',pubkey,...roles.map(String)]],previous);
export const generateRemoveUserEventTemplate=(id,pubkey,reason='',previous)=>moderation(9001,id,reason,[['p',pubkey]],previous);
export const generateEditGroupMetadataEventTemplate=(group,reason='',previous)=>{ const metadata=group.metadata||group; const tags=[]; for(const key of ['name','picture','banner','about']) if(metadata[key]) tags.push([key,metadata[key]]); for(const [key,enabled] of [['private',metadata.isPrivate],['restricted',metadata.isRestricted],['hidden',metadata.isHidden],['closed',metadata.isClosed],['livekit',metadata.hasLiveKit]]) if(enabled) tags.push([key]); if(metadata.supportedKinds?.length) tags.push(['supported_kinds',...metadata.supportedKinds.map(String)]); if(metadata.parent) tags.push(['parent',metadata.parent]); for(const child of metadata.children||[]) tags.push(['child',child]); return moderation(9002,groupId(group),reason,tags,previous); };
export const generateDeleteEventEventTemplate=(id,eventId,reason='',previous)=>moderation(9005,id,reason,[['e',eventId]],previous);
export const generateCreateGroupEventTemplate=(id,reason='',previous)=>moderation(9007,id,reason,[],previous);
export const generateDeleteGroupEventTemplate=(id,reason='',previous)=>moderation(9008,id,reason,[],previous);
export const generateCreateInviteEventTemplate=(id,code,reason='',previous)=>moderation(9009,id,reason,[['code',code]],previous);
export const generateUpdatePinListEventTemplate=(id,pins,reason='',previous)=>moderation(9010,id,reason,pins.map(pin=>[pin.type,pin.value]),previous);
export async function loadGroup({pool,groupReference,normalizedRelayURL,relayInformation}) { normalizedRelayURL ||= getNormalizedRelayURLByGroupReference(groupReference); relayInformation ||= await fetchRelayInformation(normalizedRelayURL); const metadata=parseGroupMetadataEvent(await fetchGroupMetadataEvent({pool,groupReference,normalizedRelayURL,relayInformation})); const admins=parseGroupAdminsEvent(await fetchGroupAdminsEvent({pool,groupReference,normalizedRelayURL,relayInformation})); const members=parseGroupMembersEvent(await fetchGroupMembersEvent({pool,groupReference,normalizedRelayURL,relayInformation})); return {relay:normalizedRelayURL,metadata,admins,members,reference:groupReference}; }
export async function loadGroupFromCode(pool,code) { const groupReference=parseGroupCode(code); if(!groupReference) throw new Error('invalid group code'); return loadGroup({pool,groupReference}); }
export function subscribeRelayGroupsMetadataEvents({pool,relayURL,onEvent,onError=()=>{},onConnect}) { let sub; let closed=false; (async()=>{try{const normalizedRelayURL=getNormalizedRelayURLByGroupReference({host:relayURL,id:''});const info=await fetchRelayInformation(normalizedRelayURL); if(closed)return; const relay=await pool.ensureRelay(normalizedRelayURL); onConnect?.(); sub=relay.prepareSubscription([{kinds:[39000],limit:50,authors:[info.pubkey]}],{onevent:onEvent});}catch(error){if(!closed)onError(error);}})(); return ()=>{closed=true;sub?.close?.();}; }
