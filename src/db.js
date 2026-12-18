// the database script creates a SQLite database containing the keywords
// and other info from the document

import fs from 'node:fs'
import process from 'node:process'
import jsdom from 'jsdom'

// Note: Node 22 includes built-in SQLite support.
// If we ever drop support folder older Node versions,
// we should refactor this to move away from the
// third-party better-sqlite3 package.
import Database from 'better-sqlite3'
import { getPathBasename } from './parse-path.js'
import { scrubTree } from './render.js'

const { JSDOM } = jsdom

function populateTables(db) {
  db.exec(`
    CREATE TABLE documents (
      id INTEGER PRIMARY KEY,
      local_id STRING,
      name STRING
    );
    CREATE TABLE surfaces (
      id INTEGER PRIMARY KEY,
      xml_id STRING,
      image_url STRING,
      width INTEGER,
      height INTEGER,
      image_type STRING,
      name STRING,
      position INTEGER,
      document_id INTEGER REFERENCES documents(id)
    );
    CREATE TABLE layers (
      id INTEGER PRIMARY KEY,
      xml_id STRING,
      document_id INTEGER REFERENCES documents(id)
    );
    CREATE TABLE taxonomies (
      id INTEGER PRIMARY KEY,
      name STRING,
      xml_id STRING UNIQUE,
      is_surface BOOLEAN
    );
    CREATE TABLE categories (
      id INTEGER PRIMARY KEY,
      name STRING,
      taxonomy_id INTEGER REFERENCES taxonomies(id),
      parent_category_id INTEGER REFERENCES categories(id),
      UNIQUE(name, taxonomy_id, parent_category_id)
    );
    CREATE TABLE document_taggings (
      id INTEGER PRIMARY KEY,
      document INTEGER REFERENCES documents(id),
      tag INTEGER REFERENCES tags(id)
    );
    CREATE TABLE tags (
      id INTEGER PRIMARY KEY,
      name STRING,
      xml_id STRING,
      taxonomy_id INTEGER REFERENCES taxonomies(id),
      parent_category_id INTEGER REFERENCES categories(id),
      UNIQUE(xml_id, taxonomy_id)
    );
    CREATE TABLE elements (
      id INTEGER PRIMARY KEY,
      name STRING NULL,
      type STRING,
      layer_id INTEGER REFERENCES layers(id),
      surface_id INTEGER REFERENCES surfaces(id),
      parent_id INTEGER REFERENCES elements(id)
    );
    CREATE TABLE taggings (
      id INTEGER PRIMARY KEY,
      element_id INTEGER REFERENCES elements(id),
      tag_id INTEGER REFERENCES tags(id)
    );
    CREATE INDEX IF NOT EXISTS idx_taggings_tag_id ON taggings(tag_id);
    CREATE INDEX IF NOT EXISTS idx_taggings_element_id ON taggings(element_id);
    CREATE INDEX IF NOT EXISTS idx_elements_surface_id ON elements(surface_id);
    CREATE INDEX IF NOT EXISTS idx_surfaces_document_id ON surfaces(document_id);`,
  )
}

async function createDatabase(options) {
  if (fs.existsSync(options.outputPath)) {
    fs.rmSync(options.outputPath)
  }

  const db = new Database(options.outputPath)

  // if we were passed a folder, get a list of the files; otherwise we'll just iterate over the provided paths
  let allFiles = options.inputPath
  if (options.inputFolder) {
    allFiles = fs.readdirSync(options.inputFolder).filter(f => (f.toLowerCase().endsWith('.xml'))).map(f => (`${options.inputFolder}/${f}`))
  }

  // the better-sqlite3 docs suggest this line for better performance
  db.pragma('journal_mode = WAL')

  populateTables(db)

  // author, publisher, languages, and locations are encoded in the TEI differently from other categories, so let's
  // just add those rows to the taxonomies table now

  const seedTaxonomies = db.prepare('INSERT INTO taxonomies (name, xml_id) VALUES (?,?)')

  // for the current use case in ODT we're excluding the author field; ideally this should be configurable?
  // seedTaxonomies.run('Author', 'author')
  seedTaxonomies.run('Publisher', 'publisher')
  seedTaxonomies.run('Languages', 'languages')
  seedTaxonomies.run('Locations', 'locations')

  for await (const path of allFiles) {
    try {
      await parseXml(db, path)
    }
    catch (error) {
      console.error(`Error processing ${getPathBasename(path)}: ${error}`)
    }
  }

  process.on('exit', () => db.close())
}

async function parseXml(db, path) {
  const localID = getPathBasename(path)
  console.log(`Processing file ${localID}...`)
  const xmlFile = fs.readFileSync(path).toString()
  const xml = new JSDOM(xmlFile, { contentType: 'text/xml' }).window.document

  const taxonomies = xml.querySelectorAll('taxonomy')

  const documentId = parseDocument(db, localID, xml)
  console.log('document parsed!')

  for (const tax of taxonomies) {
    const xmlId = tax.getAttribute('xml:id')
    const biblEl = tax.querySelector('bibl')

    if (!biblEl) {
      console.error(`Taxonomy ${xmlId} does not have a name (a <bibl> element) and will be skipped.`)
      continue
    }

    const name = biblEl.textContent

    db
      .prepare(`INSERT INTO taxonomies (name, xml_id, is_surface) VALUES (?, ?, true) ON CONFLICT DO NOTHING`)
      .run(name, xmlId)

    const { id } = db.prepare('SELECT id FROM taxonomies WHERE xml_id = ?').get(xmlId)

    parseTaxonomy(db, tax, id)
  }
  parseSurfaces(db, xml, documentId)
  console.log('surfaces parsed!')
  parseLayers(db, xml, documentId)
  console.log('layers parsed!')
}

function parseDocument(db, localID, xml) {
  const titleEl = xml.querySelector('teiHeader > fileDesc > titleStmt > title')
  const name = titleEl?.textContent
    ? titleEl.textContent.trim()
    : undefined

  if (!name) {
    console.error('Document has no title. Please add one.')
    process.exit(1)
  }

  const { lastInsertRowid } = db
    .prepare('INSERT INTO documents (name, local_id) VALUES (?,?)')
    .run(name, localID)

  // prepare some common db statements

  const getTag = db.prepare('SELECT id FROM tags WHERE xml_id = ? AND taxonomy_id = ?')
  const getTax = db.prepare('SELECT id FROM taxonomies WHERE xml_id = ?')
  const insertDocTag = db.prepare('INSERT INTO document_taggings (document, tag) VALUES (?,?)')
  const insertTag = db.prepare('INSERT INTO tags (name, xml_id, taxonomy_id) VALUES (?,?,?) ON CONFLICT DO NOTHING')
  const insertTax = db.prepare('INSERT INTO taxonomies (name, xml_id) VALUES (?,?) ON CONFLICT DO NOTHING')

  // get document languages
  const languages = xml.querySelectorAll('teiHeader > profileDesc > langUsage > language')
  if (languages && languages.length) {
    for (const lang of languages) {
      const code = lang.getAttribute('ident')
      const languageTax = getTax.get('languages')
      insertTag.run(lang.textContent, code, languageTax.id)
      const { id } = getTag.get(code, languageTax.id)
      insertDocTag.run(lastInsertRowid, id)
    }
  }

  // get document agents
  const agents = xml.querySelectorAll('teiHeader > fileDesc > titleStmt > respStmt')
  if (agents && agents.length) {
    for (const agent of agents) {
      const role = agent.querySelector('resp')
      const person = agent.querySelector('name')

      if (!role || !role.getAttribute('sameAs')) {
        console.error(`Document ${localID} has an agent with no defined role. Please add a role for all agents.`)
        continue
      }
      if (!person || !person.getAttribute('sameAs')) {
        console.error(`Document ${localID} has an agent with no defined name. Please add a name for all agents.`)
        continue
      }

      insertTax.run(role.textContent.replaceAll('\n', ' ').replaceAll('\t', ''), role.getAttribute('sameAs'))
      const roleRow = getTax.get(role.getAttribute('sameAs'))
      insertTag.run(person.textContent.replaceAll('\n', ' ').replaceAll('\t', ''), person.getAttribute('sameAs'), roleRow.id)

      const agentId = getTag.get(person.getAttribute('sameAs'), roleRow.id)

      insertDocTag.run(lastInsertRowid, agentId.id)
    }
  }
  // deal with authors
  // const authors = xml.querySelectorAll('teiHeader > fileDesc > titleStmt > author')
  // if (authors && authors.length) {
  //   const { id } = getTax.get('author')
  //   for (const auth of authors) {
  //     insertTag.run(auth.textContent.replaceAll('\n', ' ').replaceAll('\t', ''), auth.getAttribute('sameAs'), id)
  //     const agentId = getTag.get(auth.getAttribute('sameAs'), id)
  //     insertDocTag.run(lastInsertRowid, agentId.id)
  //   }
  // }

  // deal with publishers
  const publishers = xml.querySelectorAll('teiHeader > fileDesc > publicationStmt > publisher')
  if (publishers && publishers.length) {
    const { id } = getTax.get('publisher')
    for (const pub of publishers) {
      insertTag.run(pub.textContent.replaceAll('\n', ' ').replaceAll('\t', ''), pub.getAttribute('sameAs'), id)
      const agentId = getTag.get(pub.getAttribute('sameAs'), id)
      insertDocTag.run(lastInsertRowid, agentId.id)
    }
  }

  // deal with cities
  const locations = xml.querySelectorAll('teiHeader > fileDesc > publicationStmt > pubPlace')
  if (locations && locations.length) {
    const { id } = getTax.get('locations')
    for (const loc of locations) {
      insertTag.run(loc.textContent.replaceAll('\n', ' ').replaceAll('\t', ''), loc.getAttribute('sameAs'), id)
      const locId = getTag.get(loc.getAttribute('sameAs'), id)
      insertDocTag.run(lastInsertRowid, locId.id)
    }
  }

  // deal with keywords
  const keywords = xml.querySelectorAll('teiHeader > profileDesc > textClass > keywords > term')
  if (keywords && keywords.length) {
    for (const term of keywords) {
      insertTax.run(term.getAttribute('type'), term.getAttribute('type'))
      const { id } = getTax.get(term.getAttribute('type'))
      insertTag.run(term.textContent.replaceAll('\n', ' ').replaceAll('\t', ''), term.getAttribute('sameAs'), id)
      const tagId = getTag.get(term.getAttribute('sameAs'), id)
      insertDocTag.run(lastInsertRowid, tagId.id)
    }
  }

  return lastInsertRowid
}

function parseTaxonomy(db, el, taxonomyId, parentId = null) {
  // first we'll look only at the top level categories
  const categories = el.querySelectorAll(':scope > category')

  for (const cat of categories) {
    const childCategories = cat.querySelectorAll(':scope > category')
    const xmlId = cat.getAttribute('xml:id')
    const desc = cat.querySelector('catDesc')

    if (!desc) {
      console.error(`Category ${xmlId} does not have a name (which should be contained in a <catDesc> element) and will be skipped.`)
      continue
    }

    const name = desc.textContent
    // if this category has children, add it to the `category` table and then parse the children
    if (childCategories.length) {
      db
        .prepare('INSERT INTO categories (name, taxonomy_id, parent_category_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
        .run(name, taxonomyId, parentId)

      const { id } = parentId
        ? db.prepare('SELECT id FROM categories WHERE name = ? AND taxonomy_id = ? AND parent_category_id = ?').get(name, taxonomyId, parentId)
        : db.prepare('SELECT id FROM categories WHERE name = ? AND taxonomy_id = ? AND parent_category_id IS NULL').get(name, taxonomyId)

      parseTaxonomy(db, cat, taxonomyId, id)
      continue
    }

    // if this category is a leaf, we'll go ahead and insert it into the `tags` table
    db
      .prepare('INSERT INTO tags (name, xml_id, taxonomy_id, parent_category_id) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
      .run(name, xmlId, taxonomyId, parentId)
  }
}

function parseLayers(db, doc, documentId) {
  const layers = doc.querySelectorAll('text, sourceDoc')

  for (const layer of layers) {
    const xmlId = layer.getAttribute('xml:id')

    const { lastInsertRowid } = db
      .prepare('INSERT INTO layers (xml_id, document_id) VALUES (?, ?)')
      .run(xmlId, documentId)

    const pbEls = layer.querySelectorAll('pb')

    parsePbs(db, pbEls, layer, lastInsertRowid)
  }
}

function parsePbs(db, pbEls, layerEl, layerDbId) {
  for (const pb of pbEls) {
    const surfaceXmlId = pb.getAttribute('facs')

    if (!surfaceXmlId) {
      continue
    }

    const surfaceLookup = db
      .prepare('SELECT id FROM surfaces WHERE surfaces.xml_id = ?')
      .get(surfaceXmlId.slice(1))

    const surfaceDbId = surfaceLookup.id

    if (!surfaceDbId) {
      console.log(`<pb> element refers to ${surfaceXmlId}, which does not exist.`)
      continue
    }

    const contents = extractPb(layerEl, surfaceXmlId)
    parseTaggedDivs(db, contents, layerDbId, surfaceDbId)
  }
}

function extractPb(layerEl, surfaceID) {
  const pbElCount = layerEl.querySelectorAll('pb').length

  for (let i = 0; i < pbElCount; i++) {
    // since this function mutates the XML, we need to clone the
    // layer element each time
    const layerClone = new JSDOM(layerEl.outerHTML, { contentType: 'text/xml' }).window.document

    const pbEls = layerClone.querySelectorAll('pb')
    const pbEl = pbEls[i]
    const pbSurfaceID = pbEl.getAttribute('facs')

    if (pbSurfaceID && pbSurfaceID === surfaceID) {
      const nextPbEl = pbEls[i + 1]
      scrubTree(pbEl, 'prev')
      if (nextPbEl) {
        scrubTree(nextPbEl, 'next')
        nextPbEl.parentNode.removeChild(nextPbEl)
      }
      return layerClone
    }
  }
  return null
}

function ingestTaggedElement(db, el, type, layerId, surfaceId, parentId) {
  const name = getElementName(el)

  let elementDbId

  if (parentId) {
    const { lastInsertRowid } = db
      .prepare('INSERT INTO elements (name, type, layer_id, surface_id, parent_id) VALUES (?, ?, ?, ?, ?)')
      .run(name, type, layerId, surfaceId, parentId)

    elementDbId = lastInsertRowid
  }
  else {
    const { lastInsertRowid } = db
      .prepare('INSERT INTO elements (name, type, layer_id, surface_id) VALUES (?, ?, ?, ?)')
      .run(name, type, layerId, surfaceId)

    elementDbId = lastInsertRowid
  }

  const tagXmlIds = el
    .getAttribute('ana')
    .split(' ')
    // remove the # before each ID, if present
    .map(str => str?.replace('#', ''))

  for (const tagXmlId of tagXmlIds) {
    if (tagXmlId && tagXmlId.length) {
      const tagLookup = db
        .prepare('SELECT id FROM tags WHERE tags.xml_id = ?')
        .get(tagXmlId)

      const tagDbId = tagLookup?.id

      if (!tagDbId) {
        console.log(`Tag #${tagXmlId} not found in taxonomy element.`)
        continue
      }

      db
        .prepare('INSERT INTO taggings (element_id, tag_id) VALUES (?, ?)')
        .run(elementDbId, tagDbId)
    }
  }

  return elementDbId
}

function parseTaggedSegs(db, div, divId, layerId, surfaceId) {
  const taggedSegs = div.querySelectorAll('seg[ana]')

  for (const seg of taggedSegs) {
    ingestTaggedElement(db, seg, 'seg', layerId, surfaceId, divId)
  }
}

function parseTaggedDivs(db, surfaceContents, layerId, surfaceId) {
  const taggedDivs = surfaceContents.querySelectorAll('div[ana]')

  for (const div of taggedDivs) {
    const divId = ingestTaggedElement(db, div, 'div', layerId, surfaceId)

    parseTaggedSegs(db, div, divId, layerId, surfaceId)
  }
}

function getElementName(el) {
  if (el.nodeName === 'seg') {
    return el.textContent
  }

  if (el.nodeName === 'zone') {
    return el.getAttribute('xml:id')
  }

  const headEl = el.querySelector(':scope > head')

  if (headEl) {
    return headEl.textContent
  }

  return null
}

function parseZones(db, surface, layerId, surfaceId) {
  const taggedZones = surface.querySelectorAll('zone[ana]')

  for (const zone of taggedZones) {
    ingestTaggedElement(db, zone, 'zone', layerId, surfaceId)
  }
}

function parseSurfaces(db, xml, documentId) {
  const facsimiles = xml.querySelectorAll('facsimile')

  for (const facsimile of facsimiles) {
    const facsXmlId = facsimile.getAttribute('xml:id')

    if (facsXmlId) {
      const layerResult = db
        .prepare('INSERT INTO layers (xml_id, document_id) VALUES (?, ?)')
        .run(facsXmlId, documentId)

      const surfaces = xml.querySelectorAll('surface')

      for (let i = 0; i < surfaces.length; i++) {
        const surface = surfaces[i]
        const xmlId = surface.getAttribute('xml:id')
        const width = surface.getAttribute('lrx')
        const height = surface.getAttribute('lry')

        const labelEl = surface.querySelector('label')

        if (!labelEl) {
          console.error(`Surface ${xmlId} does not have a name (a <label> element) and will be skipped.`)
          continue
        }

        const name = labelEl.textContent

        const graphicEl = surface.querySelector('graphic')

        if (!graphicEl) {
          console.error(`Surface ${xmlId} does not have a image URL (a <graphic> element with url attribute) and will be skipped.`)
          continue
        }

        const imageURL = graphicEl.getAttribute('url')
        const mimeType = graphicEl.getAttribute('mimeType')
        const imageType = mimeType === 'application/json' ? 'iiif' : 'raster'

        const surfaceResult = db
          .prepare('INSERT INTO surfaces (name, xml_id, image_url, width, height, image_type, document_id, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(name, xmlId, imageURL, width, height, imageType, documentId, i)

        parseZones(db, surface, layerResult.lastInsertRowid, surfaceResult.lastInsertRowid)
      }
    }
  }
}

export default createDatabase
