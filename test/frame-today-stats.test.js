'use strict';
const assert = require('node:assert/strict');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createToday } = require('../server/frame/today');
const { createPeopleCounts } = require('../server/frame/people-counts');
const seen = require('../server/frame/seen');

(async () => {
    const db = getDb();
    const day = 86400000, hour = day / 24;
    const start = Date.parse('2026-12-20T00:10:00Z');
    const midnight = start - 10 * 60000;
    const iso = n => new Date(n).toISOString();
    const member = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W', probe = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7X';
    await db.prepare('INSERT INTO users (username,password_hash,subject_id,is_test) VALUES (?,?,?,0),(?,?,?,1)')
        .run('counts_member','x',member,'counts_probe','x',probe);
    seen.reset();
    seen.seenMember(member, null, start); seen.seenMember(probe, null, start);
    seen.seenGuest('192.0.2.1', 'fixture-browser', start);
    let id = 0;
    const add = async (site, type, kind, time, who=member, visibility='public') => {
        const key = String(++id);
        await db.prepare(`INSERT INTO feed_items (source_service,source_type,source_id,kind,title,url,site,site_name,
          occurred_at,actor_subject,visibility) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
            .run(site,type,key,kind,'example','https://example.test/'+key,site,site,iso(time),who,visibility);
        return key;
    };
    await add('live','stream','live',midnight-14*day);
    await add('live','stream','live',start-day); // first boundary: prior whole day only
    await add('live','stream','live',midnight-2*hour); // yesterday evening counts today
    await add('live','stream','live',start); // last boundary included
    await add('live','watched','stream',start); // not another broadcast
    await add('live','stream','live',start+1);
    await add('blog','post','update',midnight);
    await add('community','status','post',midnight-1);
    await add('blog','post','update',start,probe);
    await add('community','status','post',start,member,'followers');
    const withdrawn = await add('blog','post','update',start);
    await db.prepare("INSERT INTO feed_withdrawals (source_service,source_type,source_id,withdrawn) VALUES ('blog','post',?,true)").run(withdrawn);
    const unlisted = await add('media-hub','video','video',start);
    await db.prepare("INSERT INTO feed_item_misses (item_id) SELECT id FROM feed_items WHERE source_service='media-hub' AND source_id=?").run(unlisted);
    await add('live','recording','video',start); // not a separate new upload: a recording
    await add('live','clip','clip',start); await add('live','episode','rundown',midnight-1);
    await add('deals','offer','deal',start); await add('deals','offer','deal',start); await add('work','job','work',start);
    // Daily peak rows cannot identify the overlap across midnight, or exclude test participants.
    await db.prepare('INSERT INTO feed_peaks (day,peak,peak_at,members_day,guests_day) VALUES (?,?,?,?,?)')
        .run('2026-12-19',15,iso(midnight-2*hour),90,22);
    let now=start, dbOffline=false, reportOffline=false, reads=0, requests=0;
    const counts = createPeopleCounts({ db, seen, now: () => now });
    const people = { daily: (d) => counts.daily(d), read: async (at) => (dbOffline ? { day: iso(at).slice(0, 10), here_now: null, today: null } : counts.read(at)) };
    const stats=createToday({now:()=>now, people, db:{prepare(sql){return {all(...args){
        reads++; if(dbOffline) throw Error('synthetic database unavailable'); return db.prepare(sql).all(...args);
    }};}}, fetchImpl:async ()=>{
        requests++;
        if(reportOffline) throw Error('synthetic Report unavailable');
        return {ok:true,json:async()=>({accounts:{daily:[{day:'2026-12-20',n:7}]},totals:{pageviews:400,requests_24h:99},live:{messages:50}})};
    }});
    const app = express(); app.use('/api/v1/frame/today',stats.router);
    const server = await new Promise(resolve => { const s=app.listen(0,'127.0.0.1',()=>resolve(s)); });
    try {
        const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/v1/frame/today');
        assert.equal(res.status,200); assert.equal(res.headers.get('access-control-allow-origin'),'*');
        assert.equal(res.headers.get('cache-control'),'public, max-age=60', 'the people in it are this minute\'s');
        const body=await res.json();
        assert.equal(body.title,'OpenVibe in the last 24 hours');
        assert.deepEqual(body.stats.map(s=>s.id),['now','streams','recordings','clips','posts','videos','stories','deals','jobs']);
        assert.deepEqual(body.stats.map(s=>s.value),[2,2,1,1,2,0,1,2,1]);
        assert.deepEqual(body.stats.map(s=>s.series),[
            Array(14).fill(null),[1,...Array(12).fill(0),2],Array(14).fill(0),Array(14).fill(0),[...Array(13).fill(0),1],Array(14).fill(0),
            [...Array(13).fill(0),1],Array(14).fill(0),Array(14).fill(0)
        ]);
        for(const stat of body.stats) {
            assert.deepEqual(Object.keys(stat).sort(),['href','id','label','series','value']);
            assert.ok(stat.label.length<=14 && stat.href.startsWith('https://openvibe.'));
        }
        assert.equal(body.joined_today,7); assert.equal(body.people_here_now,2); assert.equal(body.streams_today,null); assert.equal(body.posts_today,null);
        assert.equal(body.new_videos_today,null); assert.equal(body.series.length,14); assert.equal(body.updated_at,iso(start));
        await stats.get(); assert.equal(reads,1); assert.equal(requests,1);
        now+=5*60000; dbOffline=true;
        const kept = body.stats.filter(s => s.id !== 'now');   // who is here now is unknown: no card, never an old number
        assert.deepEqual((await stats.get()).stats,kept);
        now=start+hour-1; assert.deepEqual((await stats.get()).stats,kept);
        now++; assert.deepEqual((await stats.get()).stats,[]); // failure isn't a measured zero
        now+=5*60000; dbOffline=false; reportOffline=true;
        const recovered=await stats.get(); assert.equal(recovered.stats.find(s=>s.id==='videos').value,0);
        assert.equal(recovered.joined_today,null); assert.equal(recovered.stats.find(s=>s.id==='now').value,0);
    } finally { await new Promise(resolve => server.close(resolve)); seen.reset(); }
    console.log('frame today stats: passed');
})().catch(e=>{ console.error(e); process.exitCode=1; });
