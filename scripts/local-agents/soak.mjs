// Synthetic hot-window soak. Does not launch a model or read any native store.
import assert from 'node:assert/strict';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {packages} from './paths.mjs';

const {Windows,TurnWindow,budgets} = await import(pathToFileURL(resolve(packages,'codex/dist/live-window.js')));
const duration = Number(process.argv[2] ?? 1800);
assert(Number.isFinite(duration) && duration > 0);
const slots = new Windows();
const start = performance.now();
const cpu = process.cpuUsage();
let peak = 0, rss = 0, rounds = 0, resets = 0;
const samples = [];
do {
  const active = Array.from({length:8},(_,i) => slots.reserve(String(i), () => new TurnWindow('a'+i,'t'+rounds)));
  const readers = active.map(w => w.baseline());
  let due = performance.now()+150;
  for (let n=0;n<260;n++) {
    let retained = 0;
    for (const [i,w] of active.entries()) {
      const at = performance.now();
      w.text('text','text','中'.repeat(16));
      w.tool('tool'+n%4,'echo','update','running',{output:'X'.repeat(8192)});
      if (performance.now() >= due || n === 259) {
        const page = w.pull(readers[i]);
        if (page.rebaseline_required) { resets++; readers[i]=w.baseline(); }
        else readers[i].after=page.next;
      }
      const count = w.counts;
      assert(count.ring <= budgets.ring && count.baseline <= budgets.baseline && count.frames <= budgets.frames);
      retained += count.ring + count.baseline;
      if (samples.length < 8192) samples.push(performance.now()-at);
    }
    if (performance.now()>=due) due=performance.now()+150;
    assert(retained<=budgets.total);
    peak=Math.max(peak,retained);
    rss=Math.max(rss,process.memoryUsage.rss());
    await yieldTurn();
  }
  slots.clear();
  for (const w of active) assert.deepEqual(w.counts,{blocks:0,frames:0,baseline:0,ring:0});
  rounds++;
} while (performance.now()-start < duration*1000);
global.gc?.();
samples.sort((a,b)=>a-b);
console.log({durationMs:performance.now()-start,rounds,peak,rss,resets,slots:slots.size,
  producerP95:samples[Math.ceil(samples.length*.95)-1],cpu:process.cpuUsage(cpu),memory:process.memoryUsage()});
