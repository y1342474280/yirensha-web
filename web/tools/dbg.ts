import { Rng } from '../src/core/types';
import { Engine } from '../src/core/rules';

const io = {
  refresh() {},
  say() {},
  async askChoice() { return 0; },
  async askPick(_p: number, c: any) { return [c.cards[0]]; },
  async askTarget(_p: number, c: any) { return c.targets?.[0] ?? null; },
  async askScry(_p: number, c: any) { return { toBottom: [], order: [...c.cards] }; },
  async askResonance() { return false; },
  async askResponse() { return null; },
  async askDamageTarget() { return { kind: 'hero', player: 1 }; },
  onDice() {},
} as any;

function freshish() {
  const eng = new Engine(12345, io);
  const st = eng.st;
  st.turn = 1; st.active = 0; st.phase = 'play';
  st.p[0].energy = 2; st.p[1].energy = 2;
  st.p[0].tiers = { spell: 3, equip: 3, status: 3 };
  st.p[1].tiers = { spell: 3, equip: 3, status: 3 };
  for (const p of [0, 1] as const) {
    for (const c of [...st.p[p].hand]) st.place(c, 'deck', p);
    st.rng.shuffle(st.p[p].deck);
  }
  return eng;
}

{
  const eng = freshish();
  const st = eng.st;
  st.rng = new Rng(777);
  const c = st.makeCard('否极泰来', 0);
  st.place(c, 'hand', 0);
  st.p[0].hp = 20;
  console.log('否极泰来 hand before', st.p[0].hand.length, 'hp', st.p[0].hp);
  await eng.playCard(c);
  console.log('hand after', st.p[0].hand.map((x) => st.name(x)), 'hp', st.p[0].hp);
  console.log(st.log.slice(-8).join('\n'));
}

{
  const eng = freshish();
  const st = eng.st;
  const bz = st.makeCard('兵粮寸断', 0);
  st.placeToField(bz, 0);
  st.turn = 0;
  console.log('\n--- 兵粮寸断 --- hand', st.p[0].hand.length);
  await eng.beginTurn();
  console.log('hand after', st.p[0].hand.map((x) => st.name(x)));
  console.log(st.log.slice(-12).join('\n'));
}
