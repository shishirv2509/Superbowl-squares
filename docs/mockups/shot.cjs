// Screenshots the mockups at 390x844 @2x. Run: node docs/mockups/shot.cjs
const { chromium } = require('playwright'); const path = require('path')
const dir = __dirname
const shots = [
  ['player.html?shot#open', 'player.png', false],
  ['player.html?shot#claim', 'player-claim.png', false],
  ['player.html?shot#locked', 'player-locked.png', false],
  ['trivia.html?shot#unanswered', 'trivia.png', true],
  ['trivia.html?shot#answered', 'trivia-answered.png', true],
  ['trivia.html?shot#locked', 'trivia-locked.png', true],
  ['admin.html?shot', 'admin.png', true],
]
;(async () => {
  const b = await chromium.launch()
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })
  for (const [u, out, full] of shots) {
    const p = await ctx.newPage()
    await p.goto('file://' + path.join(dir, u)); await p.reload(); await p.waitForTimeout(300)
    await p.screenshot({ path: path.join(dir, out), fullPage: full }); await p.close()
  }
  await b.close()
})()
