'use strict';
// Only synthetic layout metadata in a disposable in-memory PGlite. No service
// boot, authentication, provider, outbox or external connection.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDb } = require('openvibe-sdk/db');
const { ids } = require('openvibe-contracts');
const { createLayouts } = require('../server/layouts');
const relay = require('../server/developer/event-relay');
const realWriter = relay.writerFor;
relay.writerFor = () => ({ enqueue: async () => {} });
const db = createDb({ pglite:true, service:'layout-label-test' });
const migration = name => fs.readFileSync(path.join(__dirname,'..','migrations',name),'utf8');

const catalog = {
    id:'fixture.controls', version:1, name:'Example controls',devices:['phone','tablet','computer'],
    grid:{columns:{phone:4,tablet:8,computer:12},cell_px:{phone:44,tablet:44,computer:44}},
    theme_tokens:['danger','surface','text'],
    parts:[
        { id:'stop', name:'Emergency halt', kind:'button',required:true,pressed:true,min:{w:2,h:2,px:64},
            styles:{tints:['danger'],shapes:['round'],opacity:{min:.7,max:1},label:true}, bindings:{keys:['Space'],gamepad:['south']},never_covers:[] },
        { id:'battery',name:'Power reserve',kind:'readout',required:false,pressed:false,min:{w:1,h:1},
            styles:{tints:['text'],shapes:['pill'],opacity:{min:.4,max:1},label:true},bindings:{keys:[],gamepad:[]},never_covers:[] },
    ],
};
const layout={surface:catalog.id,surface_version:1,device:'phone',name:'Example arrangement',author:{name:'Fixture'},sharing:'private',
    parts:[
        {id:'stop',visible:true,place:{x:0,y:0,w:2,h:2},style:{tint:'danger',shape:'round',opacity:1,label:true},bindings:{keys:['Space'],gamepad:['south']}},
        {id:'battery',visible:false,place:{x:2,y:0,w:1,h:1},style:{tint:'text',shape:'pill',opacity:1,label:true},bindings:{keys:[],gamepad:[]}},
    ]};

(async()=>{
    try {
        await db.exec(migration('0079_ui_layouts.sql'));
        await db.exec(migration('0193_layout_part_names.sql'));
        await db.exec(migration('0193_layout_part_names.sql'));
        // Only the synthetic public row the ordinary metadata reader needs.
        await db.exec('CREATE TABLE users(subject_id text, deleted_at timestamptz, merged_into text, is_banned integer)');
        const user={subject_id:ids.newId('user'),display_name:'Example author'};
        await db.prepare('INSERT INTO users(subject_id,is_banned) VALUES(?,0)').run(user.subject_id);
        const store=createLayouts({db});
        const saved=await store.save(user,{catalog,layout});
        const named={stop:'Emergency halt',battery:'Power reserve'};
        const read=async id=>(await db.prepare('SELECT part_names FROM ui_layouts WHERE id=?').get(id)).part_names;
        assert.deepEqual(await read(saved.id),named);
        assert.ok(!Object.hasOwn(saved,'partNames'),'existing layout DTO unchanged');
        const active=await store.setActive(user,catalog.id,'phone',{catalog,layout});
        assert.deepEqual(await read(active.id),named);
        const newer=structuredClone(catalog);newer.parts[0].name='Emergency stop';
        const changed=await store.setActive(user,catalog.id,'phone',{catalog:newer,layout});
        assert.equal(changed.id,active.id);
        assert.deepEqual(await read(active.id),{...named,stop:'Emergency stop'});
        // An ordinary renewed catalog on already-validated saved/active
        // arrangements supplies labels as metadata without changing the DTO.
        await store.activate(user,saved.id,{catalog:newer});
        assert.deepEqual(await read(saved.id),{...named,stop:'Emergency stop'});
        await store.activate(user,saved.id,{catalog});
        assert.deepEqual(await read(saved.id),named);
        // Seed public-display status on the dummy fixture, without calling
        // a publishing endpoint or exercising visibility or account controls.
        await db.prepare("UPDATE ui_layouts SET sharing='gallery',published_at=now() WHERE id=?").run(saved.id);
        const plain=(await store.gallery())[0],html=(await store.gallery({previewNames:true}))[0];
        assert.ok(!Object.hasOwn(plain,'partNames'));
        assert.deepEqual(html.partNames,named);
        const { partNames, ...same }=html;assert.deepEqual(same,plain);
        const copy=await store.copy(user,saved.id);
        assert.deepEqual(await read(copy.id),named,'the copied dummy arrangement keeps the same product labels');
        assert.ok(!Object.hasOwn(copy,'partNames'));
        // The public gallery label projection has no reason to invent old names.
        await db.prepare("UPDATE ui_layouts SET part_names='{}'::jsonb WHERE id=?").run(saved.id);
        assert.deepEqual((await store.gallery({previewNames:true}))[0].partNames,{});
        console.log('layout label storage: catalog save/update/activation, unchanged JSON and legacy empty names');
    } finally { relay.writerFor=realWriter;await db.close(); }
})().catch(e=>{console.error(e);process.exitCode=1});
