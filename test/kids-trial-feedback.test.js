import test from 'node:test';
import assert from 'node:assert/strict';
import { GameStateManager } from '../client/src/game/GameStateManager.js';
import { ExperimentManager } from '../client/src/experiments/ExperimentManager.js';
import { TimelineManager } from '../client/src/timeline/TimelineManager.js';
import { CONFIG, GameConfigUtils } from '../client/src/config/gameConfig.js';

globalThis.window = { location: { search: '', origin: 'http://localhost' } };
const { GameApplication } = await import('../client/src/core/GameApplication.js');
const design = { initPlayerGrid: [1, 0], initAIGrid: [1, 2], target1: [1, 1], target2: [4, 4] };

function station(index, trialDesign = design) {
  const app = new GameApplication({});
  app.playerIndex = index;
  app.gameStateManager = new GameStateManager();
  app.gameStateManager.initializeTrial(0, '2P3G', trialDesign);
  for (const record of [app.gameStateManager.currentState, app.gameStateManager.trialData]) {
    Object.assign(record, { experimentIndex: 1, trialSequenceId: '1:2P3G:0' });
  }
  app.uiManager = { showGameStatus() {}, updateGameDisplay() {} };
  app.timelineManager = {};
  app.feedback = [];
  app.sent = [];
  app.networkManager = {
    isConnected: true,
    syncGameState() {},
    sendTrialComplete(packet) { app.sent.push(structuredClone(packet)); }
  };
  app.experimentManager = Object.assign(Object.create(ExperimentManager.prototype), {
    gameStateManager: app.gameStateManager,
    timelineManager: app.timelineManager,
    currentTrialCompleteCallback: result => app.feedback.push(result)
  });
  return app;
}

test.beforeEach(() => {
  CONFIG.kids.enabled = true;
  GameConfigUtils.setPlayerType(1, 'human');
  GameConfigUtils.setPlayerType(2, 'human');
});

test('guest clock expires before the winning host turn arrives', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = station(0);
  const guest = station(1);
  window.__GAME_APPLICATION__ = guest;
  guest.experimentManager.setupTimelineGameTimeout();
  t.mock.timers.tick(CONFIG.game.timing.maxTrialDurationMs);
  assert.deepEqual(guest.feedback, []);

  host._hhSync.pendingMoves = { 0: 'right', 1: 'left' };
  window.__GAME_APPLICATION__ = host;
  host.tryResolveHumanHumanTurn();
  assert.equal(host.feedback[0].success, true);
  window.__GAME_APPLICATION__ = guest;
  guest.handleRemoteTrialCompleted(host.sent[0]);
  guest.handleRemoteTrialCompleted(host.sent[0]);
  t.mock.timers.tick(2000);
  assert.deepEqual(guest.feedback.map(r => r.success), [true]);
  const saved = guest.gameStateManager.experimentData.allTrialsData;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].collaborationSucceeded, true);
  assert.equal(saved[0].stepCount, 1);
  assert.equal(saved[0].moveEvents.length, 2);
  assert.deepEqual(saved[0].player1FinalPosition, saved[0].player2FinalPosition);
});

test('host timeout is shared and a late move or state packet cannot redraw a winning board', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = station(0);
  const guest = station(1);
  window.__GAME_APPLICATION__ = host;
  host.experimentManager.setupTimelineGameTimeout();
  t.mock.timers.tick(CONFIG.game.timing.maxTrialDurationMs);
  assert.equal(host.sent.length, 1);
  window.__GAME_APPLICATION__ = guest;
  guest.handleRemoteTrialCompleted(host.sent[0]);
  for (const app of [guest, host]) {
    assert.deepEqual(app.feedback.map(r => [r.success, r.timeout]), [[false, true]]);
    const gsm = app.gameStateManager;
    const before = structuredClone(gsm.getCurrentState());
    app._hhSync.pendingMoves = { 0: 'right', 1: 'left' };
    app.tryResolveHumanHumanTurn();
    gsm.processSynchronizedMoves('right', 'left');
    gsm.processSynchronizedMovesMapped(2, 'left', 'right');
    gsm.processPlayerMove(1, 'right');
    gsm.syncState({ ...before, player1: [1, 1], player2: [1, 1] });
    assert.deepEqual(gsm.getCurrentState(), before);
    assert.deepEqual(gsm.trialData.moveEvents, []);
  }
});

test('guest that switches to SA after its local deadline can finish locally', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const guest = station(1);
  window.__GAME_APPLICATION__ = guest;
  guest.experimentManager.setupTimelineGameTimeout();
  t.mock.timers.tick(CONFIG.game.timing.maxTrialDurationMs);
  assert.equal(guest.feedback.length, 0);
  GameConfigUtils.setPlayerType(1, 'alwaysSignalAgent');
  t.mock.timers.tick(1000);
  assert.deepEqual(guest.feedback.map(r => r.timeout), [true]);
  assert.equal(guest.sent.length, 0);
});

test('skipping fixation starts one trial, and feedback uses its own result', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.document = new EventTarget();
  document.getElementById = () => ({});
  const timeline = new TimelineManager({});
  timeline.applyKidVisualTheme = () => {};
  timeline.addTrialStages('2P3G', 1, 0);
  timeline.experimentData.experiments['2P3G'] = [
    { success: false, trialData: { experimentIndex: 0, trialIndex: 0 } }
  ];
  let complete;
  const feedback = [];
  timeline.on('start-trial', data => { complete = data.onComplete; });
  timeline.on('show-trial-feedback', event => feedback.push(event.success));
  timeline.runCurrentStage();
  document.dispatchEvent(Object.assign(new Event('keydown'), { code: 'Space' }));
  t.mock.timers.tick(CONFIG.game.timing.fixationDuration);
  assert.equal(timeline.currentStageIndex, 1);
  assert.deepEqual(feedback, []);
  timeline.nextStage(); // A stray advance during play must wait for this round.
  assert.equal(timeline.currentStageIndex, 1);
  complete({ success: true, trialData: { experimentIndex: 1, trialIndex: 0 } });
  assert.deepEqual(feedback, [true]);
});

for (const { label, goals, newGoal, partnerMove, timeout, success } of [
  { label: 'same newly revealed goal', goals: [[0, 0], [4, 4]], newGoal: [1, 1], partnerMove: 'left', success: true },
  { label: 'different restaurants', goals: [[1, 1], [1, 3]], partnerMove: 'right', success: false },
  { label: 'same empty square at timeout', goals: [[0, 0], [4, 4]], partnerMove: 'left', timeout: true, success: false }
]) {
  test(label + ' agrees on both screens and in both recordings', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const trialDesign = { ...design, target1: goals[0], target2: goals[1] };
    const host = station(0, trialDesign);
    const guest = station(1, trialDesign);
    window.__GAME_APPLICATION__ = host;
    if (newGoal) {
      host.gameStateManager.addGoal(newGoal);
      host.gameStateManager.markNewGoalPresented(newGoal, 'equal_to_both');
    }
    host._hhSync.pendingMoves = { 0: 'right', 1: partnerMove };
    host.tryResolveHumanHumanTurn();
    if (timeout) {
      assert.equal(host.sent.length, 0);
      host.experimentManager.setupTimelineGameTimeout();
      t.mock.timers.tick(CONFIG.game.timing.maxTrialDurationMs);
    }
    window.__GAME_APPLICATION__ = guest;
    guest.handleRemoteTrialCompleted(host.sent[0]);
    for (const app of [host, guest]) {
      assert.deepEqual(app.feedback.map(r => r.success), [success]);
      const [saved] = app.gameStateManager.experimentData.allTrialsData;
      assert.equal(saved.collaborationSucceeded, success);
      assert.equal(saved.completed, success);
      assert.deepEqual(saved.player1FinalPosition, [1, 1]);
      assert.deepEqual(saved.player2FinalPosition, partnerMove === 'right' ? [1, 3] : [1, 1]);
      if (newGoal) assert.deepEqual(saved.newGoalPosition, newGoal);
    }
  });
}
