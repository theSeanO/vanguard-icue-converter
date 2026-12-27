'use strict';

/*
 * Vanguard 96 profile converter
 *
 * Old iCUE exports keep per-key lighting in a "StandardRgb" slot. The Vanguard 96
 * reads a second slot, tagged "Vanguard", which is missing or empty in those files.
 * The converter copies the old layers into that slot and leaves the rest alone.
 *
 * The files are XML written by the C++ "cereal" library. Three of its habits make
 * copying a block of XML harder than it sounds:
 *
 *   1. Shared objects get a number. The first appearance holds the data with the
 *      high bit set on the number; later ones only repeat the number (no high bit).
 *   2. Types are numbered the same way, and the type name is written only once.
 *   3. A class version is written only the first time that class shows up.
 *
 * After copying, all three have to be fixed up across the whole document.
 *
 * Sections: limits, XML helpers, reading, converting, zip, page.
 */


// ---- Limits -----------------------------------------------------------------
// Uploaded files are untrusted. Real exports are far below all of these.

const MAX_FILES = 50;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;
const MAX_ELEMENTS = 4000000;
const MAX_DEPTH = 200;


// ---- XML helpers ------------------------------------------------------------

const VERSION_TAG = 'cereal_class_version';
const FIRST_USE = 0x80000000;    // high bit: "this is the first appearance"
const UNTRACKED = 0x40000000;    // type id cereal uses when no type name is needed

// Direct children, optionally only those with a given tag
const children = (el, tag) => [...el.children].filter(c => !tag || c.tagName === tag);
const child = (el, tag) => el && children(el, tag)[0];

// Follow a chain of tags, e.g. descend(root, 'value0/profile')
const descend = (el, path) => path.split('/').reduce(child, el);

// The element and everything under it, in document order
const subtree = el => [el, ...el.getElementsByTagName('*')];

function addVersion(doc, el, number) {
  const tag = doc.createElement(VERSION_TAG);
  tag.textContent = number;
  el.prepend(tag);
}


// ---- Reading ----------------------------------------------------------------

// Walks the tree without recursion so a deeply nested file can't blow the stack
function checkShape(root) {
  const stack = [[root, 1]];
  let count = 0;
  while (stack.length) {
    const [el, depth] = stack.pop();
    if (depth > MAX_DEPTH) throw Error('file is nested too deeply');
    if (++count > MAX_ELEMENTS) throw Error('file has too many elements');
    for (const c of el.children) stack.push([c, depth + 1]);
  }
}

// Returns the document plus two lookups:
//   typeOf:  element -> C++ type name
//   objects: shared object number -> the <ptr_wrapper> holding its data
function parse(text) {
  // iCUE never writes a DTD. Refusing them rules out entity expansion attacks.
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) {
    throw Error('file contains a DOCTYPE, which iCUE exports never have');
  }

  const doc = new DOMParser().parseFromString(text.trim(), 'application/xml');
  if (doc.getElementsByTagName('parsererror').length || doc.documentElement.tagName !== 'cereal') {
    throw Error('not a readable iCUE profile or folder file');
  }
  checkShape(doc.documentElement);

  const elements = subtree(doc.documentElement);
  const typeNames = {};    // type number -> name
  const typeOf = new Map();
  const objects = new Map();

  for (const el of elements) {
    const typeTag = child(el, 'polymorphic_id');
    if (typeTag) {
      const value = Number(typeTag.textContent);
      if (value !== 0 && value !== UNTRACKED) {
        const number = value % FIRST_USE;
        const nameTag = child(el, 'polymorphic_name');
        if (nameTag) typeNames[number] = nameTag.textContent;
        typeOf.set(el, typeNames[number]);
      }
    }

    if (el.tagName === 'ptr_wrapper') {
      const idTag = child(el, 'id');
      if (idTag && Number(idTag.textContent) >= FIRST_USE) {
        objects.set(Number(idTag.textContent) - FIRST_USE, el);
      }
    }
  }

  return { doc, elements, typeOf, objects };
}

// The file doesn't name the class of every element, so we identify a class by
// shape: the type name for typed objects, otherwise the tag plus its child tags.
// Used only to work out where version tags belong.
function classKey(el, typeOf) {
  const isTypedData = el.tagName === 'data' && el.parentElement.tagName === 'ptr_wrapper';
  const type = isTypedData && typeOf.get(el.parentElement.parentElement);
  if (type) return 'type:' + type;

  const tag = el.tagName.replace(/^value\d+$/, 'value');
  const shape = children(el).map(c => c.tagName).filter(t => t !== VERSION_TAG).join(',');
  return tag + ':' + shape;
}

// Every keyboard lighting slot in one profile
function keyboardSlots(file, profile) {
  const slots = [];
  for (const section of children(child(profile, 'properties'))) {
    if (child(section, 'key').textContent !== 'Keyboard') continue;

    for (const property of children(descend(section, 'value/properties'))) {
      const kind = file.typeOf.get(property) || '';
      if (!kind.includes('LightingsProperty')) continue;

      const list = descend(property, 'ptr_wrapper/data/properties');
      if (!list) continue;

      for (const entry of children(list)) {
        const key = child(entry, 'key');
        if (!key) continue;
        slots.push({
          kind,
          entry,
          layers: entry.getElementsByTagName('layers')[0],
          capability: (child(key, 'hidCaps') || child(key, 'capability') || {}).textContent,
          model: (child(key, 'deviceLightingType') || {}).textContent,
        });
      }
    }
  }
  return slots;
}

// The slot to copy from: per-key RGB with at least one layer, "Default" preferred
function findSourceSlot(slots) {
  const usable = slots.filter(s =>
    s.kind.startsWith('Aggregated') &&
    s.capability === 'StandardRgb' &&
    s.model !== 'Vanguard' &&
    s.layers && s.layers.children.length);
  return usable.find(s => s.model === 'Default') || usable[0];
}


// ---- Converting -------------------------------------------------------------

// Takes the text of a .cueprofile or .cuefolder and returns the converted text.
// The original document is edited in place, so anything not touched here survives.
function convert(text) {
  const file = parse(text);
  const { doc, typeOf, objects } = file;
  const root = doc.documentElement;
  const folder = child(root, 'profile_folder');
  const profiles = file.elements.filter(el => el.tagName === 'profile' && child(el, 'properties'));
  if (!profiles.length) throw Error('no profiles found in this file');

  // Note every class version before moving anything around
  const versions = new Map();
  for (const el of file.elements) {
    const tag = child(el, VERSION_TAG);
    if (tag) versions.set(classKey(el, typeOf), tag.textContent);
  }

  const copies = new Set();     // every element we duplicated
  const orphaned = new Set();   // classes whose version tag we overwrote
  let copiedCount = 0;

  // Deep copy that remembers types. Capped, since a crafted file could use
  // shared references to make the output grow without bound.
  function copy(node) {
    const originals = subtree(node);
    copiedCount += originals.length;
    if (copiedCount > MAX_ELEMENTS) throw Error('file expands to an unreasonable size');

    const clone = node.cloneNode(true);
    const clones = subtree(clone);
    originals.forEach((original, i) => {
      copies.add(clones[i]);
      if (typeOf.has(original)) typeOf.set(clones[i], typeOf.get(original));
    });
    return clone;
  }

  // Step 1: fill the Vanguard slot in each profile
  const converted = [];
  const skipped = [];
  for (const profile of profiles) {
    const slots = keyboardSlots(file, profile);
    const source = findSourceSlot(slots);
    if (!source) {
      skipped.push(child(profile, 'name').textContent);
      continue;
    }

    const target = slots.find(s =>
      s.kind === source.kind && s.capability === 'StandardRgb' && s.model === 'Vanguard');

    if (target) {
      const oldValue = child(target.entry, 'value');
      for (const el of subtree(oldValue)) {
        if (child(el, VERSION_TAG)) orphaned.add(classKey(el, typeOf));
      }
      oldValue.replaceWith(copy(child(source.entry, 'value')));
    } else {
      // Older exports have no Vanguard slot, so append a copy of the source
      const list = source.entry.parentElement;
      const duplicate = copy(source.entry);
      const entry = doc.createElement('value' + list.children.length);
      while (duplicate.firstChild) entry.appendChild(duplicate.firstChild);
      copies.add(entry);
      child(child(entry, 'key'), 'deviceLightingType').textContent = 'Vanguard';
      list.appendChild(entry);
    }

    converted.push({ profile, layers: source.layers.children.length });
  }
  if (!converted.length) throw Error('no per-key keyboard lighting layers found');

  // Step 2: repair cereal's bookkeeping. Order matters: objects, types, versions.
  renumberObjects(root, objects, copies, copy);
  renumberTypes(doc, typeOf);
  placeVersions(doc, typeOf, versions, copies, orphaned);

  // Step 3: give profiles new IDs so they import alongside the originals.
  // References to the old IDs (folder tree, profile switching) are updated too.
  const newIds = new Map();
  for (const profile of profiles) {
    newIds.set(child(profile, 'id').textContent, '{' + crypto.randomUUID() + '}');
  }
  for (const el of subtree(root)) {
    if (!el.children.length && newIds.has(el.textContent)) el.textContent = newIds.get(el.textContent);
  }
  // The stored hash no longer matches an edited profile
  for (const { profile } of converted) {
    if (child(profile, 'hash')) child(profile, 'hash').textContent = '';
  }

  // Rename the folder, or the profile if this is a single profile
  const nameTag = folder
    ? descend(folder, 'folder/ptr_wrapper/data/base/name')
    : child(profiles[0], 'name');
  const name = nameTag.textContent + ' Vanguard 96';
  nameTag.textContent = name;

  let note;
  if (folder) {
    note = `${converted.length} of ${profiles.length} profiles given Vanguard keyboard lighting`;
    if (skipped.length) note += `; unchanged, no keyboard layers: ${skipped.join(', ')}`;
  } else {
    note = `${converted[0].layers} keyboard layers added for Vanguard, everything else kept`;
  }

  return {
    name,
    note,
    ext: folder ? '.cuefolder' : '.cueprofile',
    xml: '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(root) + '\n',
  };
}

// Number shared objects 1, 2, 3... in reading order. A copy of an object counts
// as a new object. A reference that now comes before its data gets the data.
function renumberObjects(root, objects, copies, copy) {
  const assigned = new Map();   // 'O' (original) or 'C' (copy) + old number -> new number
  let next = 1;

  function walk(el, depth) {
    if (depth > MAX_DEPTH) throw Error('file is nested too deeply');

    if (el.tagName === 'ptr_wrapper') {
      const idTag = child(el, 'id');
      const value = idTag ? Number(idTag.textContent) : 0;

      if (value) {
        const oldNumber = value % FIRST_USE;
        const isReference = value < FIRST_USE;
        const ownKey = (copies.has(el) ? 'C' : 'O') + oldNumber;

        let seenKey = null;
        if (assigned.has(ownKey)) seenKey = ownKey;
        else if (isReference && assigned.has('O' + oldNumber)) seenKey = 'O' + oldNumber;

        if (seenKey) {
          // Already written once: keep only the number
          for (const c of children(el)) if (c !== idTag) c.remove();
          idTag.textContent = assigned.get(seenKey);
        } else {
          if (isReference) {
            // Its data hasn't appeared yet, so bring it here
            const target = objects.get(oldNumber);
            if (!target) throw Error('broken reference in file');
            const full = copy(target);
            while (el.firstChild) el.firstChild.remove();
            while (full.firstChild) el.appendChild(full.firstChild);
          }
          assigned.set(ownKey, next);
          child(el, 'id').textContent = next + FIRST_USE;
          next++;
        }
      }
    }

    for (const c of children(el)) walk(c, depth + 1);
  }

  walk(root, 1);
}

// Same idea for types: the first use gets the high bit and the name
function renumberTypes(doc, typeOf) {
  const numbers = new Map();
  for (const el of subtree(doc.documentElement)) {
    const idTag = child(el, 'polymorphic_id');
    const type = typeOf.get(el);
    if (!idTag || !type) continue;

    let nameTag = child(el, 'polymorphic_name');
    if (numbers.has(type)) {
      idTag.textContent = numbers.get(type);
      if (nameTag) nameTag.remove();
    } else {
      numbers.set(type, numbers.size + 1);
      idTag.textContent = numbers.get(type) + FIRST_USE;
      if (!nameTag) {
        nameTag = doc.createElement('polymorphic_name');
        nameTag.textContent = type;
        idTag.after(nameTag);
      }
    }
  }
}

// Make sure each class version sits on the first appearance of that class.
// Original tags stay put unless a copy now comes first: classes with the same
// shape can't be told apart, so we avoid removing anything we don't have to.
function placeVersions(doc, typeOf, versions, copies, orphaned) {
  const written = new Set();
  const takenByCopy = new Set();

  for (const el of subtree(doc.documentElement)) {
    if (el.tagName === VERSION_TAG || !el.isConnected) continue;

    const key = classKey(el, typeOf);
    const tag = child(el, VERSION_TAG);

    if (copies.has(el)) {
      if (tag) tag.remove();
      if (!written.has(key) && versions.has(key)) {
        addVersion(doc, el, versions.get(key));
        written.add(key);
        takenByCopy.add(key);
      }
    } else if (tag) {
      if (takenByCopy.has(key)) {
        tag.remove();
        takenByCopy.delete(key);
      }
      written.add(key);
    } else if (orphaned.has(key) && !written.has(key)) {
      addVersion(doc, el, versions.get(key));
      written.add(key);
    }
  }
}


// ---- Zip --------------------------------------------------------------------
// Just enough of the zip format to bundle several downloads, with no
// compression and no third-party library.

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

function crc32(bytes) {
  let crc = ~0;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
  return ~crc >>> 0;
}

// Packs [value, byteCount] pairs as little-endian bytes
function pack(fields) {
  const out = [];
  for (const [value, size] of fields) {
    for (let i = 0; i < size; i++) out.push(Math.floor(value / 256 ** i) % 256);
  }
  return new Uint8Array(out);
}

function zip(files) {
  const entries = [];     // file headers and data
  const directory = [];   // index written at the end
  let offset = 0;

  for (const file of files) {
    const name = new TextEncoder().encode(file.file);
    const data = new TextEncoder().encode(file.xml);
    const shared = [
      [20, 2],            // version needed
      [0x800, 2],         // flags: UTF-8 names
      [0, 2],             // method: stored
      [0, 2],             // time
      [0x5B9A, 2],        // date (fixed)
      [crc32(data), 4],
      [data.length, 4],   // compressed size
      [data.length, 4],   // real size
      [name.length, 2],
      [0, 2],             // extra field length
    ];
    entries.push(pack([[0x04034b50, 4], ...shared]), name, data);
    directory.push(
      pack([[0x02014b50, 4], [20, 2], ...shared, [0, 2], [0, 2], [0, 2], [0, 4], [offset, 4]]),
      name);
    offset += 30 + name.length + data.length;
  }

  const directorySize = directory.reduce((sum, part) => sum + part.length, 0);
  const end = pack([
    [0x06054b50, 4], [0, 4],
    [files.length, 2], [files.length, 2],
    [directorySize, 4], [offset, 4], [0, 2],
  ]);
  return new Blob([...entries, ...directory, end]);
}


// ---- Page -------------------------------------------------------------------

// Output names come from inside the uploaded file, so clean them up before
// using them as download or zip entry names
function safeName(name) {
  let clean = name.normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')        // control and invisible characters
    .replace(/[\\/:*?"<>|]/g, '-')          // path separators and reserved symbols
    .replace(/^[.\s]+|[.\s]+$/g, '');       // leading/trailing dots and spaces
  clean = [...clean].slice(0, 60).join('').trim();

  // Windows won't allow these as file names
  if (!clean || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean)) clean = 'profile ' + clean;
  return clean.trim();
}

const byId = id => document.getElementById(id);
let results = [];
let busy = false;

// textContent only, never innerHTML: file and profile names are untrusted
function report(text, isError) {
  const line = document.createElement('li');
  line.textContent = text;
  if (isError) line.className = 'bad';
  byId('log').appendChild(line);
  return line;
}

async function handleFiles(list) {
  if (busy || !list.length) return;
  busy = true;
  results = [];
  byId('log').textContent = '';
  byId('dl').hidden = true;

  if (list.length > MAX_FILES) {
    report(`Only the first ${MAX_FILES} files are converted at a time.`, true);
    list = list.slice(0, MAX_FILES);
  }

  const usedNames = new Set();
  let totalBytes = 0;

  for (const file of list) {
    const line = report(`Converting ${file.name}…`);
    await new Promise(resolve => setTimeout(resolve, 30));   // let the page repaint

    try {
      if (!/\.(cueprofile|cuefolder)$/i.test(file.name)) {
        throw Error('only .cueprofile and .cuefolder files are accepted');
      }
      if (file.size > MAX_FILE_BYTES) throw Error('file is larger than 100 MB');
      if (totalBytes + file.size > MAX_TOTAL_BYTES) {
        throw Error('batch is over 300 MB; convert this one separately');
      }
      totalBytes += file.size;

      const result = convert(await file.text());

      // Add a number if two files would end up with the same name
      const base = safeName(result.name);
      let outName = base;
      for (let n = 2; usedNames.has((outName + result.ext).toLowerCase()); n++) {
        outName = base + ' ' + n;
      }
      outName += result.ext;
      usedNames.add(outName.toLowerCase());

      results.push({ file: outName, xml: result.xml });
      line.textContent = `✓ ${file.name} → ${outName} (${result.note})`;
    } catch (error) {
      line.className = 'bad';
      line.textContent = `✗ ${file.name}: ${error.message}`;
    }
  }

  byId('dl').hidden = !results.length;
  busy = false;
}

// One result downloads as is; several are zipped together
function download() {
  const single = results.length === 1;
  const blob = single
    ? new Blob([results[0].xml], { type: 'application/octet-stream' })
    : zip(results);

  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = single ? results[0].file : 'Vanguard 96 files.zip';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

byId('in').addEventListener('change', event => {
  const files = [...event.target.files];
  event.target.value = '';     // so picking the same file again still fires
  handleFiles(files);
});

for (const type of ['dragover', 'dragleave', 'drop']) {
  addEventListener(type, event => {
    event.preventDefault();
    byId('drop').classList.toggle('over', type === 'dragover');
    if (type === 'drop') handleFiles([...event.dataTransfer.files]);
  });
}

byId('dl').addEventListener('click', download);
