import { NetworkManager } from '../network/NetworkManager.js';
import { GameStateManager } from '../game/GameStateManager.js';
import { UIManager } from '../ui/UIManager.js';
import { ExperimentManager } from '../experiments/ExperimentManager.js';
import { TimelineManager } from '../timeline/TimelineManager.js';
import { CONFIG, GameConfigUtils } from '../config/gameConfig.js';
import { GameHelpers } from '../utils/GameHelpers.js';
import {
  getChildIdFromUrl,
  getKidEventIdFromUrl,
  getKidStationIdFromUrl,
  getParticipantIdFromUrl,
  getProlificPidFromUrl
} from '../utils/ParticipantUtils.js';
import { getPlayerDisplayInfo } from '../utils/DisplayPerspectiveUtils.js';
import { DataSyncManager } from '../utils/DataSyncManager.js';
import { uploadKidsWorkbook } from '../utils/KidsDriveUpload.js';

export class GameApplication {
  constructor(container) {
    this.container = container;
    this.networkManager = null;
    this.gameStateManager = null;
    this.uiManager = null;
    this.experimentManager = null;
    this.timelineManager = null;
    this.dataSyncManager = null;
    this.isInitialized = false;
    this.playerIndex = 0; // 0 = red player, 1 = orange player
    this.gameConfig = null; // Store game configuration from server
    this.useTimelineFlow = true; // Enable timeline flow by default
    this.currentRoomId = null; // Track active multiplayer room ID for export
    this.lastRoomId = null;
    this.excelSnapshotFilename = null;
    this.excelSnapshotTimer = null;
    this.excelSnapshotInProgress = false;
    this.excelSnapshotPendingReason = null;
    this.finalExcelSaveRequested = false;
    this.excelUploadQueue = Promise.resolve();

    // Synchronized human-human turn state
    this._hhSync = {
      pendingMoves: { 0: null, 1: null },
      waitingMessageTimer: null,
      waitingMessageDelayMs: 5000
    };

    // Real-time synchronization state
    this._rtSync = {
      syncInterval: null
    };

    // Guard to prevent duplicate trial completion handling
    this._trialCompleteHandled = false;
    this._timelineRoomJoinPromise = null;
    this._timelineRoomJoinKey = null;

    // Partner inactivity tracking for human-human mode
    this._inactivityTracking = {
      enabled: false,
      partnerLastMoveTime: null,
      inactivityTimerId: null,
      experimentType: null,
      inactivityTimeoutMs: CONFIG?.multiplayer?.inactivityFallback?.timeoutMs || 60000, // 1 minute
      checkIntervalMs: CONFIG?.multiplayer?.inactivityFallback?.checkIntervalMs || 5000 // Check every 5 seconds
    };
  }

  async start(options = {}) {
    const { mode = 'human-ai', experimentType = '2P2G', roomId = null, useTimeline = true } = options;

    // Check URL parameters for timeline preference
    const urlParams = new URLSearchParams(window.location.search);
    this.useTimelineFlow = urlParams.get('timeline') !== 'false' && useTimeline;

    const kidModeParam = urlParams.get('kidMode');
    if (kidModeParam === 'false') {
      CONFIG.kids.enabled = false;
    }
    if (CONFIG.kids.enabled) {
      const rawKidPartner = String(urlParams.get('kidPartner') || CONFIG.kids.partnerMode || 'human').toLowerCase();
      const kidPartner = rawKidPartner === 'committed' ? 'committed' : 'human';
      const kidCommittedAgent = GameConfigUtils.configureKidCommittedAgent(
        kidPartner === 'human' ? 'sa-model' : urlParams.get('kidCommittedAgent') ||
        urlParams.get('kidCommittedAgentType') ||
        urlParams.get('kidAI')
      );
      CONFIG.kids.partnerMode = kidPartner;
      CONFIG.kids.eventId = getKidEventIdFromUrl() || CONFIG.kids.eventId || 'default';
      CONFIG.kids.stationId = getKidStationIdFromUrl() || CONFIG.kids.stationId || '';
      const kidWaitMs = Number(urlParams.get('kidWaitMs') || urlParams.get('teammateWaitMs'));
      if (Number.isFinite(kidWaitMs) && kidWaitMs > 0) {
        CONFIG.kids.teammateWaitMaxDuration = kidWaitMs;
      }
      GameConfigUtils.setPlayerType(2, kidPartner === 'committed' ? kidCommittedAgent : 'human');
    }

    const aiParam = urlParams.get('ai');
    if (aiParam && !CONFIG.kids.enabled) {
      // Accept (canonical): 'llm' | 'llm-tom' | 'vlm' | 'vlm-tom' | 'rl_joint' | 'rl_individual' | 'committedAgent'
      // Legacy aliases accepted: 'gpt' | 'gpt-ToM' | 'vlm-ToM' | 'ai'
      GameConfigUtils.setPlayerType(2, aiParam);
    }

    console.log(`Starting application with timeline flow: ${this.useTimelineFlow}`);

    try {
      // Initialize components
      await this.initialize(mode, experimentType, roomId);

      // Start the appropriate flow
      if (this.useTimelineFlow) {
        await this.startTimelineFlow(mode, experimentType, roomId);
      } else {
        // Legacy flow
        if (mode === 'human-human') {
          await this.startMultiplayerMode(experimentType, roomId);
        } else {
          await this.startSinglePlayerMode(experimentType);
        }
      }

      console.log('Application started successfully');
    } catch (error) {
      console.error('Failed to start application:', error);
      throw error;
    }
  }

  async initialize(mode, experimentType, roomId) {
    if (this.isInitialized) return;

    // Initialize core managers
    this.gameStateManager = new GameStateManager();
    this.uiManager = new UIManager(this.container);

    // Initialize timeline manager if using timeline flow
    if (this.useTimelineFlow) {
      this.timelineManager = new TimelineManager(this.container);
      this.setupTimelineEventHandlers();
    }

    // Initialize experiment manager with or without timeline
    this.experimentManager = new ExperimentManager(
      this.gameStateManager,
      this.uiManager,
      this.timelineManager
    );

    this.dataSyncManager = new DataSyncManager({
      // Checkpoints stay local in the browser. Google Drive receives only the
      // upserted Excel workbook created after DOB/trials/final save.
      scriptUrl: '',
      uploadEnabled: false,
      participantIdProvider: () => (
        this.timelineManager?.experimentData?.participantId ||
        getParticipantIdFromUrl() ||
        getChildIdFromUrl() ||
        null
      )
    });
    try { window.__DATA_SYNC_MANAGER__ = this.dataSyncManager; } catch (_) { /* noop */ }

    // Initialize network manager if needed
    const urlParams = new URLSearchParams(window.location.search);
    const skipNetwork = urlParams.get('skipNetwork') === 'true';

    if (!skipNetwork) {
      try {
        this.networkManager = new NetworkManager();
        await this.networkManager.connect();
        this.setupNetworkEventHandlers();
        console.log('✅ Network manager initialized');
        try { window.__NETWORK_MANAGER__ = this.networkManager; } catch (_) { /* ignore */ }
      } catch (error) {
        console.warn('⚠️ Failed to initialize network manager:', error.message);
        console.log('💡 You can test timeline with mock multiplayer using: ?skipNetwork=true');
        this.networkManager = null;
      }
    } else {
      console.log('⚠️ Network connection skipped for testing');
      this.networkManager = null;
    }

    // Set up UI event handlers
    this.setupUIEventHandlers();

    this.isInitialized = true;

    // Make GameApplication available globally for ExperimentManager communication
    try { window.__GAME_APPLICATION__ = this; } catch (_) { /* ignore */ }

    this.recordDataCheckpoint('session_started', {
      mode,
      experimentType,
      roomId,
      url: window.location.href,
      userAgent: navigator.userAgent,
      online: navigator.onLine !== false
    }, { priority: 'high' });

    // Proactively fetch and cache LLM/VLM model for accurate recording (e.g., partnerFallbackAIType)
    try { await this.experimentManager?.logCurrentAIModel?.(); } catch (_) { /* noop */ }
  }

  async startTimelineFlow(mode, experimentType, roomId) {
    console.log(`🎬 Starting timeline flow for ${mode} mode`);

    // Check if we should skip network connection for testing
    const urlParams = new URLSearchParams(window.location.search);
    const skipNetwork = urlParams.get('skipNetwork') === 'true';

    if (CONFIG.kids?.enabled) {
      const kidCommittedAgent = GameConfigUtils.configureKidCommittedAgent(
        CONFIG.kids.partnerMode === 'human' ? 'sa-model' : urlParams.get('kidCommittedAgent') ||
        urlParams.get('kidCommittedAgentType') ||
        urlParams.get('kidAI')
      );
      if (CONFIG.kids.partnerMode === 'committed') {
        GameConfigUtils.setPlayerType(2, kidCommittedAgent);
      } else if (CONFIG.kids.partnerMode === 'human') {
        GameConfigUtils.setPlayerType(2, 'human');
      }
    }

    // Default to configured fallback AI when not explicitly set
    if (!['llm', 'llm-tom', 'vlm', 'vlm-tom', 'human', 'rl_joint', 'rl_individual', 'committedAgent', 'alwaysCommittedAgent', 'alwaysSignalAgent', 'signalAgent', 'twoStageSignalAgent', 'gpt', 'gpt-ToM', 'vlm-ToM'].includes(CONFIG.game.players.player2.type)) {
      GameConfigUtils.setPlayerType(2, CONFIG.multiplayer.fallbackAIType || 'rl_joint');
    }
    this.uiManager.setPlayerInfo(0, CONFIG.game.players.player2.type === 'human' ? 'human-human' : 'human-ai');

    if (!skipNetwork) {
      if (this.networkManager && this.networkManager.isConnected) {
        console.log('🌐 Enabling real multiplayer integration for collaboration phases');
        this.setupMultiplayerTimelineIntegration(experimentType, roomId);
      } else {
        console.log('🤖 Using mock multiplayer for timeline (server not available or skipped)');
        this.setupMockMultiplayerForTimeline();
      }
    }

    // Start the complete timeline flow
    this.timelineManager.start();
  }

  setupMultiplayerTimelineIntegration(experimentType, roomId) {
    const joinTimelineRoom = async (data = {}) => {
      const joinExperimentType = data.experimentType || CONFIG?.kids?.mainExperimentType || experimentType;
      const eventId = data.eventId || CONFIG?.kids?.eventId || getKidEventIdFromUrl() || 'default';
      const stationId = data.stationId || CONFIG?.kids?.stationId || getKidStationIdFromUrl() || '';
      const participantId = data.participantId || this.timelineManager?.experimentData?.participantId || getParticipantIdFromUrl() || null;
      const childId = data.childId || this.timelineManager?.experimentData?.childId || getChildIdFromUrl() || participantId || null;
      const joinKey = JSON.stringify({
        roomId: roomId || null,
        gameMode: 'human-human',
        experimentType: joinExperimentType,
        eventId
      });

      if (this.currentRoomId && this._timelineRoomJoinKey === joinKey) {
        return { roomId: this.currentRoomId };
      }

      if (this._timelineRoomJoinPromise && this._timelineRoomJoinKey === joinKey) {
        return this._timelineRoomJoinPromise;
      }

      CONFIG.game.players.player2.type = 'human';
      console.log('🎮 Set player2 type to human for multiplayer experiment');

      this._timelineRoomJoinKey = joinKey;
      this._timelineRoomJoinPromise = this.networkManager.joinRoom({
        roomId,
        gameMode: 'human-human',
        experimentType: joinExperimentType,
        eventId,
        stationId,
        childId
      }).then((room) => {
        console.log('Joined room during timeline flow:', room);
        return room;
      }).catch((error) => {
        this._timelineRoomJoinPromise = null;
        this._timelineRoomJoinKey = null;
        throw error;
      });

      return this._timelineRoomJoinPromise;
    };

    // Handle multiplayer connection within timeline flow
    this.timelineManager.on('waiting-for-partner', async (data) => {
      console.log('Timeline requesting partner connection...');

      try {
        await joinTimelineRoom(data);
      } catch (error) {
        console.error('Failed to join room during timeline:', error);
        // Could emit an error event back to timeline here
      }
    });

    this.timelineManager.on('kid-teammate-barrier-ready', async (data) => {
      console.log('🎮 Kid teammate barrier reached - joining room and marking match-ready');
      if (!this.networkManager || !this.networkManager.isConnected) {
        console.warn('⚠️ Network manager not available for kid teammate barrier');
        return;
      }

      try {
        await joinTimelineRoom(data);
        this.networkManager.setMatchPlayReady();
      } catch (error) {
        console.error('Failed to mark kid teammate barrier ready:', error);
      }
    });

    this.timelineManager.on('kid-matchmaking-cancelled', (data = {}) => {
      console.log('🚪 Kid matchmaking cancelled - leaving room', data);
      try {
        this.networkManager?.leaveRoom?.(data.reason || 'kid-matchmaking-cancelled');
        this.lastRoomId = this.currentRoomId || this.lastRoomId;
        this.currentRoomId = null;
        this._timelineRoomJoinPromise = null;
        this._timelineRoomJoinKey = null;
      } catch (error) {
        console.warn('Failed to leave kid matchmaking room:', error);
      }
    });

    // Handle player ready event from timeline
    this.timelineManager.on('player-ready', () => {
      console.log('🎮 Timeline player clicked ready - forwarding to network');
      if (this.networkManager && this.networkManager.isConnected) {
        this.networkManager.setPlayerReady();
      } else {
        console.warn('⚠️ Network manager not available for player ready');
      }
    });

    // Handle match-play space readiness from timeline
    this.timelineManager.on('match-play-ready', () => {
      console.log('🎮 Timeline match-play SPACE pressed - forwarding to network');
      if (this.networkManager && this.networkManager.isConnected) {
        this.networkManager.setMatchPlayReady();
      } else {
        console.warn('⚠️ Network manager not available for match-play-ready');
      }
    });

    this.timelineManager.on('kid-start-ready', () => {
      console.log('🎮 Timeline kid start SPACE pressed - forwarding to network');
      if (this.networkManager && this.networkManager.isConnected) {
        this.networkManager.setKidStartReady();
      } else {
        console.warn('⚠️ Network manager not available for kid-start-ready');
      }
    });

    // Handle partner status check from timeline
    this.timelineManager.on('check-partner-status', async (data) => {
      console.log('🔍 Timeline checking partner status...');

      // Check if we have an active network connection and room
      if (!this.networkManager || !this.networkManager.isConnected) {
        console.log('❌ No network connection - switching to AI mode');
        this.activateAIFallbackForExperiment(data.experimentType);
        return;
      }

      // Check if we're in a room with other players
      const isInRoom = !!this.currentRoomId;

      if (!isInRoom) {
        console.log('❌ Not in a room - switching to AI mode');
        this.activateAIFallbackForExperiment(data.experimentType);
        return;
      }

      // Try to ping the server to check room status
      try {
        // Send a ping to check if we're still connected and in a room
        this.networkManager.socket.emit('ping-room-status');

        // Wait for response with a timeout
        const response = await new Promise((resolve) => {
          const timeout = setTimeout(() => resolve(null), 2000); // 2 second timeout

          this.networkManager.socket.once('room-status-response', (status) => {
            clearTimeout(timeout);
            resolve(status);
          });
        });

        if (!response) {
          console.log('❌ No response from server - switching to AI mode');
          this.activateAIFallbackForExperiment(data.experimentType);
          // Mark partner status as checked
          if (this.timelineManager) {
            this.timelineManager.partnerStatusChecked = true;
            this.timelineManager.shouldSkipMatchPlay = true;
          }
          return;
        }

        // Check if room has other players
        const hasOtherPlayers = response.playerCount > 1;

        if (!hasOtherPlayers) {
          console.log('❌ No other players in room - switching to AI mode');
          this.activateAIFallbackForExperiment(data.experimentType);
          // Mark partner status as checked
          if (this.timelineManager) {
            this.timelineManager.partnerStatusChecked = true;
            this.timelineManager.shouldSkipMatchPlay = true;
          }
          return;
        }

        console.log('✅ Partner status check passed - partner appears to be connected');
        // Mark partner status as checked and confirmed
        if (this.timelineManager) {
          this.timelineManager.partnerStatusChecked = true;
          this.timelineManager.shouldSkipMatchPlay = false;
        }

      } catch (error) {
        console.error('Error checking partner status:', error);
        console.log('❌ Error checking partner status - switching to AI mode');
        this.activateAIFallbackForExperiment(data.experimentType);
        // Mark partner status as checked
        if (this.timelineManager) {
          this.timelineManager.partnerStatusChecked = true;
          this.timelineManager.shouldSkipMatchPlay = true;
        }
      }
    });
  }

  setupMockMultiplayerForTimeline() {
    console.log('🤖 Setting up mock multiplayer timeline events...');

    // Mock multiplayer events for timeline testing when server isn't available
    this.timelineManager.on('waiting-for-partner', async (data) => {
      console.log('🤖 Mock: Timeline waiting for partner - simulating connection...');

      // Ensure we're in human-human mode for this experiment (even in mock mode)
      CONFIG.game.players.player2.type = 'human';
      console.log('🎮 Mock: Set player2 type to human for mock multiplayer experiment');

      // Simulate finding a partner after 2 seconds
      setTimeout(() => {
        console.log('🤖 Mock: Partner found, showing ready button');
        this.timelineManager.emit('partner-connected', {
          players: [
            { id: 'mock-player1', name: 'You' },
            { id: 'mock-player2', name: 'AI Partner' }
          ]
        });
      }, 2000);
    });

    this.timelineManager.on('player-ready', () => {
      console.log('🤖 Mock: Player clicked ready, simulating partner ready...');

      // Simulate both players ready after 1 second
      setTimeout(() => {
        console.log('🤖 Mock: Both players ready, starting game');
        this.uiManager.setPlayerInfo(0, 'human-human');
        this.timelineManager.emit('all-players-ready', {
          gameMode: 'human-human',
          players: [
            { id: 'mock-player1', playerIndex: 0 },
            { id: 'mock-player2', playerIndex: 1 }
          ]
        });
      }, 1000);
    });

    this.timelineManager.on('kid-teammate-barrier-ready', () => {
      console.log('🤖 Mock: Kid teammate barrier ready, simulating both players ready...');
      setTimeout(() => {
        this.uiManager.setPlayerInfo(0, 'human-human');
        this.timelineManager.emit('all-players-ready', {
          gameMode: 'human-human',
          players: [
            { id: 'mock-player1', playerIndex: 0 },
            { id: 'mock-player2', playerIndex: 1 }
          ]
        });
      }, 1000);
    });

    console.log('✅ Mock multiplayer timeline events registered');
  }

  setupTimelineEventHandlers() {
    if (!this.timelineManager) return;

    // Handle timeline save-data event
    this.timelineManager.on('save-data', (experimentData) => {
      console.log('💾 Timeline requesting data save:', experimentData);
      this.finalExcelSaveRequested = true;
      this.cancelPendingExcelSnapshot();
      this.recordDataCheckpoint('final_export_requested', {
        completed: experimentData?.completed,
        completionCode: experimentData?.completionCode || '',
        experimentOrder: experimentData?.experimentOrder || [],
        questionnaire: experimentData?.questionnaire || null
      }, { priority: 'high' });
      this.saveExperimentData(experimentData);
    });

    this.timelineManager.on('data-checkpoint', ({ eventType, payload, options } = {}) => {
      this.recordDataCheckpoint(eventType || 'timeline_checkpoint', payload || {}, options || {});
    });

    // Handle any multiplayer-specific timeline events
    this.timelineManager.on('partner-connected', () => {
      console.log('👥 Partner connected via timeline');
    });

    this.timelineManager.on('all-players-ready', () => {
      console.log('🎮 All players ready via timeline');
    });

    // Record AI fallback events initiated by the timeline (waiting/match timeouts)
    this.timelineManager.on('fallback-to-ai', (payload) => {
      try {
        const { reason = 'unknown', stage = 'waiting-for-partner', at = Date.now(), fallbackAIType = null } = payload || {};
        // Best-effort: ensure exact GPT model cached before recording
        try { this.experimentManager?.logCurrentAIModel?.(); } catch (_) { /* noop */ }
        this.gameStateManager?.recordPartnerFallback?.({ reason, stage, at, fallbackAIType,
          aiPlayerNumber: payload?.aiPlayerNumber || (this.playerIndex === 0 ? 2 : 1),
          experimentType: payload?.experimentType || null });
        this.timelineManager?.recordKidMatchFallback?.(reason, fallbackAIType);
        this.recordDataCheckpoint('fallback_to_ai', {
          reason,
          stage,
          at,
          fallbackAIType
        }, { priority: 'high' });
        // Proactively fetch and persist GPT model so fallback AI type can be exact (e.g., gpt-4o)
        try { this.experimentManager?.logCurrentAIModel?.(); } catch (_) { /* noop */ }
      } catch (_) { /* noop */ }
    });

    // Note: Trial start/end inactivity tracking is now handled via direct
    // communication from ExperimentManager (handleTrialStart/handleTrialEnd)

    console.log('📡 Timeline event handlers setup completed');
  }

  getDataCheckpointContext() {
    const timelineData = this.timelineManager?.experimentData || {};
    const currentState = this.gameStateManager?.getCurrentState?.() || {};
    const currentMode = this.timelineManager?.gameMode ||
      (CONFIG?.game?.players?.player2?.type === 'human' ? 'human-human' : 'human-ai');
    const displayPerspective = getPlayerDisplayInfo(this.playerIndex, currentMode);

    return {
      participantId: timelineData.participantId || getParticipantIdFromUrl() || null,
      childId: timelineData.childId || getChildIdFromUrl() || null,
      participantDob: timelineData.participantDob || null,
      participantAgeReferenceDate: timelineData.participantAgeReferenceDate || null,
      participantAgeYears: timelineData.participantAgeYears ?? null,
      participantAgeMonths: timelineData.participantAgeMonths ?? null,
      participantAgeDays: timelineData.participantAgeDays ?? null,
      participantAgeTotalDays: timelineData.participantAgeTotalDays ?? null,
      eventId: timelineData.eventId || CONFIG?.kids?.eventId || getKidEventIdFromUrl() || null,
      stationId: timelineData.stationId || CONFIG?.kids?.stationId || getKidStationIdFromUrl() || null,
      roomId: this.currentRoomId || this.lastRoomId || null,
      gameMode: currentMode,
      playerIndex: this.playerIndex,
      currentStageIndex: this.timelineManager?.currentStageIndex ?? null,
      currentExperimentType: currentState.experimentType || null,
      currentTrialIndex: currentState.trialIndex ?? null,
      trialPhase: currentState.trialPhase || null,
      partnerFallbackAIType: timelineData.partnerFallbackAIType || null,
      kidMatchOutcome: timelineData.kidMatchOutcome || null,
      fallbackReason: timelineData.fallbackReason || null,
      displayPerspectiveEnabled: displayPerspective.displayPerspectiveEnabled,
      displaySelfColor: displayPerspective.displaySelfColor,
      displayPartnerColor: displayPerspective.displayPartnerColor,
      canonicalPlayerIndex: displayPerspective.canonicalPlayerIndex,
      timestamp: new Date().toISOString()
    };
  }

  recordDataCheckpoint(eventType, payload = {}, options = {}) {
    if (!this.dataSyncManager || !eventType) return;
    try {
      const checkpointPayload = {
        ...this.getDataCheckpointContext(),
        ...payload
      };
      this.dataSyncManager.enqueue(eventType, checkpointPayload, options)
        .catch(error => console.warn('Failed to queue data checkpoint:', eventType, error));
      if (this.shouldCreateExcelSnapshot(eventType)) {
        this.scheduleExcelSnapshot(eventType);
      }
    } catch (error) {
      console.warn('Failed to record data checkpoint:', eventType, error);
    }
  }

  shouldCreateExcelSnapshot(eventType) {
    if (!CONFIG?.kids?.enabled) return false;
    if (this.finalExcelSaveRequested) return false;
    return eventType === 'dob_submitted' ||
      eventType === 'trial_completed' ||
      eventType === 'questionnaire_submitted';
  }

  cancelPendingExcelSnapshot() {
    if (this.excelSnapshotTimer) {
      clearTimeout(this.excelSnapshotTimer);
      this.excelSnapshotTimer = null;
    }
    this.excelSnapshotPendingReason = null;
  }

  scheduleExcelSnapshot(reason, delayMs = 500) {
    if (!CONFIG?.server?.enableGoogleDriveSave || !CONFIG?.server?.googleAppsScriptUrl) return;
    if (this.finalExcelSaveRequested) return;
    if (this.excelSnapshotTimer) clearTimeout(this.excelSnapshotTimer);
    this.excelSnapshotTimer = setTimeout(() => {
      this.excelSnapshotTimer = null;
      this.saveExcelSnapshot(reason);
    }, delayMs);
  }

  saveExcelSnapshot(reason) {
    if (this.finalExcelSaveRequested) return;

    if (this.excelSnapshotInProgress) {
      this.excelSnapshotPendingReason = reason || 'pending';
      return;
    }

    this.excelSnapshotInProgress = true;
    try {
      const data = { ...(this.timelineManager?.experimentData || {}) };
      this.saveExperimentData(data, {
        snapshot: true,
        snapshotReason: reason || 'snapshot',
        localDownload: false,
        showAlert: false,
        notifyTimeline: false
      });
    } finally {
      this.excelSnapshotInProgress = false;
      if (this.excelSnapshotPendingReason && !this.finalExcelSaveRequested) {
        const pendingReason = this.excelSnapshotPendingReason;
        this.excelSnapshotPendingReason = null;
        this.scheduleExcelSnapshot(pendingReason, 1000);
      }
    }
  }

  getStableExcelFilename(exportObj) {
    if (this.excelSnapshotFilename) return this.excelSnapshotFilename;
    const safeId = String(exportObj.participantId || 'participant').replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeEvent = String(exportObj.eventId || CONFIG?.kids?.eventId || 'event').replace(/[^a-zA-Z0-9_-]/g, '_');
    const sessionId = String(this.dataSyncManager?.sessionId || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '_');
    this.excelSnapshotFilename = `experiment_data_${safeId}_${safeEvent}_${sessionId}.xlsx`;
    return this.excelSnapshotFilename;
  }

  downloadBase64File(base64Data, filename, mimeType) {
    try {
      if (typeof document === 'undefined' || typeof window === 'undefined' || typeof atob !== 'function') {
        return false;
      }

      const binary = atob(base64Data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }

      const blob = new Blob([bytes], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.style.display = 'none';

      const parent = document.body || document.documentElement;
      parent.appendChild(link);
      link.click();
      parent.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 0);
      return true;
    } catch (error) {
      console.warn('⚠️ Local file download failed:', error);
      return false;
    }
  }

  notifyDataSaveSuccess() {
    setTimeout(() => {
      try {
        if (this.timelineManager) {
          this.timelineManager.emit('data-save-success', { cloudConfirmed: false });
        }
      } catch (_) {
        // Ignore UI feedback errors
      }
    }, 0);
  }

  downloadJsonExport(exportObj) {
    const bytes = new TextEncoder().encode(JSON.stringify(exportObj));
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    const id = String(exportObj.participantId || 'participant').replace(/[^a-zA-Z0-9_-]/g, '_');
    return this.downloadBase64File(btoa(binary), `experiment-data-${id}-${Date.now()}.json`, 'application/json');
  }

  saveExperimentData(data, options = {}) {
    // Save/export experiment data in legacy-compatible shape
    try {
      const isSnapshot = options.snapshot === true;
      const snapshotReason = options.snapshotReason || '';
      if (!isSnapshot && CONFIG?.kids?.enabled) {
        this.finalExcelSaveRequested = true;
        this.cancelPendingExcelSnapshot();
      }
      // Pull comprehensive trial data from GameStateManager (legacy: allTrialsData)
      const gsData = this.gameStateManager?.getExperimentData?.() || { allTrialsData: [], successThreshold: {} };

      // Participant ID: kids use child/childId first, then existing Prolific IDs.
      let participantId = null;
      let prolificPid = null;
      let childId = null;
      try {
        prolificPid = getProlificPidFromUrl();
        childId = data.childId || getChildIdFromUrl();
        participantId = data.participantId || getParticipantIdFromUrl() || `participant_${Date.now()}`;
      } catch (_) {
        participantId = data.participantId || `participant_${Date.now()}`;
        childId = data.childId || null;
      }

      // Determine room id (from runtime or payload)
      const roomId = this.currentRoomId || this.lastRoomId || data.roomId || null;
      const sessionGameMode = (this.timelineManager?.gameMode === 'human-human') ? 'human-human' : 'human-ai';
      const displayPerspective = getPlayerDisplayInfo(this.playerIndex, sessionGameMode);

      // Legacy-compatible export object
      const exportObj = {
        participantId,
        childId: childId || null,
        prolificPid: prolificPid || null,
        timestamp: new Date().toISOString(),
        experimentOrder: data.experimentOrder || (CONFIG?.game?.experiments?.order) || [],
        allTrialsData: gsData.allTrialsData || [],
        fallbackEvents: gsData.fallbackEvents || [],
        dataSchemaVersion: 'kids-canonical-events-v1',
        questionnaireData: data.questionnaire || null,
        participantDob: data.participantDob || null,
        participantAgeReferenceDate: data.participantAgeReferenceDate || null,
        participantAgeYears: data.participantAgeYears ?? null,
        participantAgeMonths: data.participantAgeMonths ?? null,
        participantAgeDays: data.participantAgeDays ?? null,
        participantAgeTotalDays: data.participantAgeTotalDays ?? null,
        eventId: data.eventId || CONFIG?.kids?.eventId || null,
        stationId: data.stationId || CONFIG?.kids?.stationId || null,
        queueStartTime: data.queueStartTime || null,
        matchReadyTime: data.matchReadyTime || null,
        warmupTrialCount: data.warmupTrialCount ?? 0,
        neutralWaitStartTime: data.neutralWaitStartTime || null,
        neutralWaitEndTime: data.neutralWaitEndTime || null,
        neutralWaitMs: data.neutralWaitMs ?? null,
        kidMatchOutcome: data.kidMatchOutcome || null,
        fallbackReason: data.fallbackReason || null,
        partnerFallbackAIType: data.partnerFallbackAIType || null,
        kidCommittedAgentType: CONFIG?.kids?.committedAgentType || null,
        kidCommittedAgentLabel: CONFIG?.kids?.committedAgentLabel || null,
        kidCommittedAgentFitSource: CONFIG?.kids?.committedAgentFitSource || null,
        kidCommittedAgentParameters: this.experimentManager?.alwaysSignalAgent?.getConfig?.()
          || CONFIG?.game?.agent?.alwaysSignal || null,
        displayPerspectiveEnabled: displayPerspective.displayPerspectiveEnabled,
        displaySelfColor: displayPerspective.displaySelfColor,
        displayPartnerColor: displayPerspective.displayPartnerColor,
        canonicalPlayerIndex: displayPerspective.canonicalPlayerIndex,
        waitMinigameEnabled: data.waitMinigameEnabled ?? false,
        waitMinigameStartTime: data.waitMinigameStartTime || null,
        waitMinigameEndTime: data.waitMinigameEndTime || null,
        waitMinigameDurationMs: data.waitMinigameDurationMs ?? null,
        waitMinigameJumpCount: data.waitMinigameJumpCount ?? 0,
        waitMinigameCollisionCount: data.waitMinigameCollisionCount ?? 0,
        successThreshold: gsData.successThreshold || {},
        completionCode: data.completionCode || '',
        excelSaveMode: isSnapshot ? 'snapshot' : 'final',
        excelSnapshotReason: snapshotReason,
        excelSnapshotSessionId: this.dataSyncManager?.sessionId || null,
        version: (CONFIG?.game?.version) || '2.0.0',
        experimentType: sessionGameMode === 'human-human' ? 'human-human' : 'human-AI',
        roomId,
        // Add waiting time data
        waitingDuration: data.waitingDuration || 0,
        waitingDetails: data.waitingDetails || []
      };

      if (!isSnapshot) this.recordDataCheckpoint('final_export', exportObj, { priority: 'high' });

      // Local Excel download uses the exact workbook bytes that are uploaded to Google Drive.

      // Try legacy-style Excel export using SheetJS if available
      const scriptUrl = CONFIG.server.googleAppsScriptUrl;
      const enableGDrive = CONFIG.server.enableGoogleDriveSave;
      const hasXlsx = typeof window !== 'undefined' && typeof window.XLSX !== 'undefined';

      if (hasXlsx) {
        try {
          const XLSX = window.XLSX;
          const wb = XLSX.utils.book_new();

          // Process trial data into a flat table (include roomId as an extra column)
          const trials = exportObj.allTrialsData || [];
          if (trials.length > 0) {
            // Normalize rows to a stable header set to prevent column mismatches
            const processed = trials.map(t => {
              const o = {};
              for (const k in t) {
                // Store the unbounded event stream in its own sheet (Excel cells cap at 32767 chars).
                if (k === 'moveEvents') continue;
                const v = t[k];
                // Flatten arrays/objects for Excel cells
                o[k] = (Array.isArray(v) || (v && typeof v === 'object')) ? JSON.stringify(v) : v;
              }
              // Add roomId column to each row (explicit)
              o.roomId = exportObj.roomId || '';
              // Add participantId per row for easier analysis join
              o.participantId = exportObj.participantId;
              o.childId = exportObj.childId || '';
              o.participantDob = exportObj.participantDob || '';
              o.participantAgeReferenceDate = exportObj.participantAgeReferenceDate || '';
              o.participantAgeYears = exportObj.participantAgeYears ?? '';
              o.participantAgeMonths = exportObj.participantAgeMonths ?? '';
              o.participantAgeDays = exportObj.participantAgeDays ?? '';
              o.participantAgeTotalDays = exportObj.participantAgeTotalDays ?? '';
              o.eventId = exportObj.eventId || '';
              o.stationId = exportObj.stationId || '';
              o.queueStartTime = exportObj.queueStartTime || '';
              o.matchReadyTime = exportObj.matchReadyTime || '';
              o.warmupTrialCount = exportObj.warmupTrialCount ?? '';
              o.neutralWaitStartTime = exportObj.neutralWaitStartTime || '';
              o.neutralWaitEndTime = exportObj.neutralWaitEndTime || '';
              o.neutralWaitMs = exportObj.neutralWaitMs ?? '';
              o.kidMatchOutcome = exportObj.kidMatchOutcome || '';
              o.fallbackReason = exportObj.fallbackReason || '';
              o.sessionPartnerFallbackAIType = exportObj.partnerFallbackAIType || '';
              o.kidCommittedAgentType = exportObj.kidCommittedAgentType || '';
              o.kidCommittedAgentLabel = exportObj.kidCommittedAgentLabel || '';
              o.kidCommittedAgentFitSource = exportObj.kidCommittedAgentFitSource || '';
              o.age = exportObj.participantAgeTotalDays != null
                ? exportObj.participantAgeTotalDays / 365.2425 : '';
              o.rlAgentType = t.partnerAgentType === 'SA-model' ? 'sa-model'
                : t.partnerAgentType === 'human' ? 'human' : t.partnerAgentType;
              // Also include explicit prolificPid for verification/debugging
              o.prolificPid = exportObj.prolificPid || '';
              // Add current player number (1 or 2) for human-human mode analysis
              o.currentPlayer = (this.playerIndex !== undefined) ? (this.playerIndex + 1) : null;
              o.displayPerspectiveEnabled = exportObj.displayPerspectiveEnabled ? 'true' : 'false';
              o.displaySelfColor = exportObj.displaySelfColor || '';
              o.displayPartnerColor = exportObj.displayPartnerColor || '';
              o.canonicalPlayerIndex = exportObj.canonicalPlayerIndex ?? '';
              // Legacy naming: prefer distanceCondition in exports
              if (o.newGoalConditionType && !o.distanceCondition) {
                o.distanceCondition = o.newGoalConditionType;
              }
              // Drop non-legacy alias from export to avoid confusion
              delete o.newGoalConditionType;
              return o;
            });

            // Build a stable union of all keys across rows
            const headerSet = new Set();
            processed.forEach(row => Object.keys(row).forEach(k => headerSet.add(k)));

            // Prefer a sensible column order for readability; include common fields first if present
            const preferredOrder = [
              'trialIndex', 'experimentType', 'trialPhase', 'partnerAgentType',
              'currentPlayer', 'participantId', 'childId', 'prolificPid', 'roomId', 'eventId', 'stationId',
              'displayPerspectiveEnabled', 'displaySelfColor', 'displayPartnerColor', 'canonicalPlayerIndex',
              'participantDob', 'participantAgeReferenceDate',
              'participantAgeYears', 'participantAgeMonths', 'participantAgeDays', 'participantAgeTotalDays',
              'queueStartTime', 'matchReadyTime',
              'warmupTrialCount', 'neutralWaitStartTime', 'neutralWaitEndTime', 'neutralWaitMs',
              'kidMatchOutcome', 'fallbackReason', 'sessionPartnerFallbackAIType',
              'kidCommittedAgentType', 'kidCommittedAgentLabel', 'kidCommittedAgentFitSource',
              'humanPlayerIndex', 'aiPlayerIndex',
              'player1StartPosition', 'player2StartPosition', 'initialGoalPositions',
              'partnerFallbackOccurred', 'partnerFallbackReason', 'partnerFallbackStage', 'partnerFallbackTime',
              'partnerFallbackAIType',
              'collaborationSucceeded',
              'player1GoalReachedStep', 'player2GoalReachedStep',
              'newGoalPresented', 'newGoalPosition', 'distanceCondition', 'isNewGoalCloserToPlayer2',
              'trialStartTime',
              'gptFallbackOccurred', 'gptFallbackAgentType', 'gptFallbackCount', 'gptFallbackFirstStep', 'gptFallbackFirstTimeMs',
              'gptFallbackLastError', 'gptFallbackLastFallbackDirection',
              'gptFallbackToRlOccurred', 'gptFallbackToRlCount', 'gptFallbackToRlFirstStep', 'gptFallbackToRlFirstTimeMs',
              'gptFallbackToRlLastError', 'gptFallbackToRlLastFallbackDirection',
              'gptErrorEvents',
              'currentPlayerIndex',
              'player1Trajectory', 'player2Trajectory', 'player1Actions', 'player2Actions', 'player1RT', 'player2RT',
              'player1CurrentGoal', 'player2CurrentGoal', 'player1FirstDetectedGoal', 'player2FirstDetectedGoal',
              'player1FinalReachedGoal', 'player2FinalReachedGoal', 'firstDetectedSharedGoal'
            ];
            const headers = [];
            // Add preferred keys that exist
            preferredOrder.forEach(k => { if (headerSet.has(k)) { headers.push(k); headerSet.delete(k); } });
            // Append any remaining keys in alphabetical order for determinism
            headers.push(...Array.from(headerSet).sort());

            // Map row values by header order to avoid misaligned columns
            const wsData = [
              headers,
              ...processed.map(row => headers.map(h => (h in row) ? row[h] : ''))
            ];

            const ws = XLSX.utils.aoa_to_sheet(wsData);
            XLSX.utils.book_append_sheet(wb, ws, 'ExperimentData');
            const events = trials.flatMap(t => (t.moveEvents || []).map(event => ({
              participantId: exportObj.participantId, roomId: exportObj.roomId || '',
              experimentType: t.experimentType, trialIndex: t.trialIndex,
              trialPhase: t.trialPhase, ...Object.fromEntries(Object.entries(event).map(([key, value]) =>
                [key, Array.isArray(value) ? JSON.stringify(value) : value]))
            })));
            if (events.length) XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(events), 'MoveEvents');
          } else {
            const ws = XLSX.utils.aoa_to_sheet([["No experimental data available"], [new Date().toISOString()]]);
            XLSX.utils.book_append_sheet(wb, ws, 'ExperimentData');
          }

          // Meta sheet
          // Determine partner agent type summary for meta
          const p2Type = (CONFIG?.game?.players?.player2?.type) || '';
          const partnerAgentType = (function(){
            const p1Type = (CONFIG?.game?.players?.player1?.type);
            const p2Type = (CONFIG?.game?.players?.player2?.type);
            const t = (p1Type !== 'human') ? p1Type : ((p2Type !== 'human') ? p2Type : 'human');
            if (t === 'human') return 'human';
            {
              const raw = String(t || '');
              const lower = raw.toLowerCase().trim();
              const isLlm = (lower === 'llm' || lower === 'llm-tom' || lower === 'gpt' || lower === 'gpt-tom' || lower === 'gpttom' || raw === 'gpt-ToM');
              const isVlm = (lower === 'vlm' || lower === 'vlm-tom' || lower === 'vlmtom' || raw === 'vlm-ToM');
              if (isLlm) {
                const model = (CONFIG?.game?.agent?.llm?.model) || (CONFIG?.game?.agent?.gpt?.model);
                if (model && String(model).trim().length > 0) {
                  return String(model);
                } else {
                  console.warn('⚠️ LLM model not cached in CONFIG for export, using configured default');
                  return 'gpt-4o';
                }
              }
              if (isVlm) {
                const model = (CONFIG?.game?.agent?.vlm?.model);
                if (model && String(model).trim().length > 0) {
                  return String(model);
                } else {
                  return 'gpt-4o-mini';
                }
              }
            }
            if (t === 'rl_joint') return 'joint-rl';
            if (t === 'rl_individual') return 'individual-rl';
            if (t === 'alwaysCommittedAgent') return 'alwaysCommittedAgent';
            if (t === 'alwaysSignalAgent') return CONFIG?.kids?.committedAgentLabel || 'SA-model';
            if (t === 'signalAgent') return 'signalAgent';
            if (t === 'twoStageSignalAgent') return 'twoStageSignalAgent';
            if (t === 'ai') return (CONFIG?.game?.agent?.type === 'individual') ? 'individual-rl' : 'joint-rl'; // legacy safety
            return t || 'unknown';
          })();

          const fallbackEvents = (gsData && Array.isArray(gsData.fallbackEvents)) ? gsData.fallbackEvents : [];

          // Calculate collaboration success statistics
          const allTrials = exportObj.allTrialsData || [];
          const collaborationTrials = allTrials.filter(trial =>
            trial.experimentType && trial.experimentType.includes('2P')
          );
          const collaborationSuccessCount = collaborationTrials.filter(trial =>
            trial.collaborationSucceeded === true
          ).length;
          const collaborationSuccessRate = collaborationTrials.length > 0
            ? Math.round((collaborationSuccessCount / collaborationTrials.length) * 100)
            : 0;

          const metaRows = [
            ['dataSchemaVersion', exportObj.dataSchemaVersion],
            ['participantId', exportObj.participantId],
            ['childId', exportObj.childId || ''],
            ['prolificPid', exportObj.prolificPid || ''],
            ['participantDob', exportObj.participantDob || ''],
            ['participantAgeReferenceDate', exportObj.participantAgeReferenceDate || ''],
            ['participantAgeYears', exportObj.participantAgeYears ?? ''],
            ['participantAgeMonths', exportObj.participantAgeMonths ?? ''],
            ['participantAgeDays', exportObj.participantAgeDays ?? ''],
            ['participantAgeTotalDays', exportObj.participantAgeTotalDays ?? ''],
            ['eventId', exportObj.eventId || ''],
            ['stationId', exportObj.stationId || ''],
            ['queueStartTime', exportObj.queueStartTime || ''],
            ['matchReadyTime', exportObj.matchReadyTime || ''],
            ['warmupTrialCount', exportObj.warmupTrialCount ?? ''],
            ['neutralWaitStartTime', exportObj.neutralWaitStartTime || ''],
            ['neutralWaitEndTime', exportObj.neutralWaitEndTime || ''],
            ['neutralWaitMs', exportObj.neutralWaitMs ?? ''],
            ['waitMinigameEnabled', exportObj.waitMinigameEnabled ? 'true' : 'false'],
            ['waitMinigameStartTime', exportObj.waitMinigameStartTime || ''],
            ['waitMinigameEndTime', exportObj.waitMinigameEndTime || ''],
            ['waitMinigameDurationMs', exportObj.waitMinigameDurationMs ?? ''],
            ['waitMinigameJumpCount', exportObj.waitMinigameJumpCount ?? ''],
            ['waitMinigameCollisionCount', exportObj.waitMinigameCollisionCount ?? ''],
            ['kidMatchOutcome', exportObj.kidMatchOutcome || ''],
            ['fallbackReason', exportObj.fallbackReason || ''],
            ['partnerFallbackAIType', exportObj.partnerFallbackAIType || ''],
            ['kidCommittedAgentType', exportObj.kidCommittedAgentType || ''],
            ['kidCommittedAgentLabel', exportObj.kidCommittedAgentLabel || ''],
            ['kidCommittedAgentFitSource', exportObj.kidCommittedAgentFitSource || ''],
            ['kidCommittedAgentParameters', JSON.stringify(exportObj.kidCommittedAgentParameters || {})],
            ['displayPerspectiveEnabled', exportObj.displayPerspectiveEnabled ? 'true' : 'false'],
            ['displaySelfColor', exportObj.displaySelfColor || ''],
            ['displayPartnerColor', exportObj.displayPartnerColor || ''],
            ['canonicalPlayerIndex', exportObj.canonicalPlayerIndex ?? ''],
            ['roomId', exportObj.roomId || ''],
            ['experimentOrder', JSON.stringify(exportObj.experimentOrder || [])],
            ['experimentType', exportObj.experimentType],
            ['partnerAgentType', partnerAgentType],
            ['fallbackEventCount', fallbackEvents.length],
            ['fallbackEvents', JSON.stringify(fallbackEvents)],
            ['waitingDuration', exportObj.waitingDuration || 0],
            ['waitingDetails', JSON.stringify(exportObj.waitingDetails || [])],
            ['collaborationTrialsTotal', collaborationTrials.length],
            ['collaborationSuccessCount', collaborationSuccessCount],
            ['collaborationSuccessRate', collaborationSuccessRate],
            ['excelSaveMode', exportObj.excelSaveMode],
            ['excelSnapshotReason', exportObj.excelSnapshotReason || ''],
            ['excelSnapshotSessionId', exportObj.excelSnapshotSessionId || ''],
            ['version', exportObj.version],
            ['timestamp', exportObj.timestamp]
          ];
          const metaSheet = XLSX.utils.aoa_to_sheet(metaRows);
          XLSX.utils.book_append_sheet(wb, metaSheet, 'Meta');

          // Collaboration Summary sheet
          const collaborationSummaryRows = [
            ['Metric', 'Value'],
            ['Total Collaboration Trials', collaborationTrials.length],
            ['Collaboration Successes', collaborationSuccessCount],
            ['Collaboration Failures', collaborationTrials.length - collaborationSuccessCount],
            ['Collaboration Success Rate (%)', collaborationSuccessRate],
            ['', ''], // Empty row for spacing
            ['Experiment Type', 'Success Count', 'Total Trials', 'Success Rate (%)']
          ];

          // Add per-experiment-type breakdown
          const experimentTypes = [...new Set(collaborationTrials.map(t => t.experimentType))];
          experimentTypes.forEach(expType => {
            const expTrials = collaborationTrials.filter(t => t.experimentType === expType);
            const expSuccesses = expTrials.filter(t => t.collaborationSucceeded === true).length;
            const expRate = expTrials.length > 0 ? Math.round((expSuccesses / expTrials.length) * 100) : 0;
            collaborationSummaryRows.push([expType, expSuccesses, expTrials.length, expRate]);
          });

          const collaborationSheet = XLSX.utils.aoa_to_sheet(collaborationSummaryRows);
          XLSX.utils.book_append_sheet(wb, collaborationSheet, 'CollaborationSummary');

          // Questionnaire sheet
          const q = exportObj.questionnaireData || exportObj.questionnaire || {};
          let qSheet;
          if (q && typeof q === 'object' && !Array.isArray(q)) {
            const headers = Object.keys(q);
            const values = headers.map(h => q[h]);
            qSheet = XLSX.utils.aoa_to_sheet([headers, values]);
          } else if (Array.isArray(q)) {
            qSheet = XLSX.utils.aoa_to_sheet(q);
          } else {
            qSheet = XLSX.utils.aoa_to_sheet([["Questionnaire"], [JSON.stringify(q)]]);
          }
          XLSX.utils.book_append_sheet(wb, qSheet, 'Questionnaire');

          // Write workbook and send to Apps Script
          // IMPORTANT:
          // Avoid `btoa(String.fromCharCode.apply(...))` on large buffers (can throw due to argument limits).
          // SheetJS can output base64 directly, which is much more robust for Prolific-sized datasets.
          let base64;
          try {
            base64 = XLSX.write(wb, { bookType: 'xlsx', type: 'base64' });
          } catch (e) {
            // Fallback for older SheetJS builds: write ArrayBuffer and convert to base64 in chunks
            const wbout = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
            const bytes = new Uint8Array(wbout);
            const chunkSize = 0x8000; // 32KB chunks to avoid call-stack/argument limits
            let binary = '';
            for (let i = 0; i < bytes.length; i += chunkSize) {
              const sub = bytes.subarray(i, i + chunkSize);
              binary += String.fromCharCode.apply(null, sub);
            }
            base64 = btoa(binary);
          }
          const ts = new Date().toISOString().replace(/[:.]/g, '-');
          const safeId = String(exportObj.participantId).replace(/[^a-zA-Z0-9_-]/g, '_');
          const safeRoom = String(exportObj.roomId || 'no-room').replace(/[^a-zA-Z0-9_-]/g, '_');
          const useStableKidExcelFile = CONFIG?.kids?.enabled && (isSnapshot || this.excelSnapshotFilename);
          const excelFilename = useStableKidExcelFile
            ? this.getStableExcelFilename(exportObj)
            : `experiment_data_${safeId}_room_${safeRoom}_${ts}.xlsx`;

          let localDownloadSucceeded = false;
          if (options.localDownload !== false) {
            localDownloadSucceeded = this.downloadBase64File(
              base64,
              excelFilename,
              'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
            );
            if (localDownloadSucceeded) {
              console.log('✅ Local Excel data file download triggered:', excelFilename);
            } else {
              console.warn('⚠️ Local Excel data file download was not available in this browser context.');
            }
          } else {
            console.log('💾 Silent Excel snapshot prepared:', excelFilename);
          }

          this.recordDataCheckpoint(isSnapshot ? 'excel_snapshot_created' : 'final_excel_created', {
            filename: excelFilename,
            localDownloadSucceeded,
            trialCount: trials.length,
            googleDriveUploadEnabled: !!(enableGDrive && scriptUrl),
            snapshot: isSnapshot,
            snapshotReason
          }, { priority: 'high' });

          if (enableGDrive && scriptUrl) {
            const formData = new FormData();
            formData.append('filename', excelFilename);
            formData.append('filedata', base64);
            formData.append('filetype', 'excel');
            if (useStableKidExcelFile) {
              formData.append('upsert', 'true');
              formData.append('updateKey', excelFilename);
            }
            if (isSnapshot) {
              formData.append('snapshot', 'true');
              formData.append('snapshotReason', snapshotReason);
              formData.append('sessionId', this.dataSyncManager?.sessionId || '');
              formData.append('participantId', exportObj.participantId || '');
            }

            this.excelUploadRevision = Math.max(Date.now(), (this.excelUploadRevision || 0) + 1);
            const uploadRevision = this.excelUploadRevision;
            const uploadExcelWorkbook = () => (CONFIG.kids?.enabled
              ? uploadKidsWorkbook(excelFilename, base64, uploadRevision, isSnapshot, CONFIG.server.url || '')
              : fetch(scriptUrl, { method: 'POST', mode: 'no-cors', body: formData }))
              .then((receipt) => {
                console.log('✅ Google Drive save attempted via Apps Script:', excelFilename);
                this.recordDataCheckpoint(isSnapshot ? 'excel_snapshot_google_drive_upload_attempted' : 'final_google_drive_upload_attempted', {
                  filename: excelFilename,
                  uploadAttemptedAt: new Date().toISOString(),
                  snapshot: isSnapshot,
                  snapshotReason,
                  cloudConfirmed: CONFIG.kids?.enabled === true,
                  fileId: receipt?.fileId || null,
                  folderId: receipt?.folderId || null,
                  sha256: receipt?.sha256 || null,
                  uploadRevision
                }, { priority: 'high' });
                if (isSnapshot) return;
                // Provide user feedback like legacy and notify timeline
                try {
                  if (options.notifyTimeline !== false && this.timelineManager) {
                    this.timelineManager.emit('data-save-success', { cloudConfirmed: true });
                  }
                  if (options.showAlert !== false) {
                    alert('Data saved successfully!');
                  }
                } catch (e) {
                  // Ignore UI feedback errors
                }
              })
              .catch(err => {
                console.warn('⚠️ Google Drive save failed. Local Excel download was already attempted.', err);
                this.recordDataCheckpoint(isSnapshot ? 'excel_snapshot_google_drive_upload_failed' : 'final_google_drive_upload_failed', {
                  filename: excelFilename,
                  error: err?.message || String(err),
                  snapshot: isSnapshot,
                  snapshotReason
                }, { priority: 'high' });
                if (!isSnapshot && localDownloadSucceeded) {
                  this.notifyDataSaveSuccess();
                }
              });

            this.excelUploadQueue = (this.excelUploadQueue || Promise.resolve())
              .catch(() => {})
              .then(uploadExcelWorkbook);
          } else {
            console.warn('⚠️ Google Drive save disabled or missing Apps Script URL. Local Excel download was attempted if enabled.');
            if (!isSnapshot && localDownloadSucceeded) {
              this.notifyDataSaveSuccess();
            }
          }
        } catch (e) {
          console.warn('⚠️ Excel export failed. Local Excel download and Google Drive upload were not completed.', e);
          if (!isSnapshot && options.localDownload !== false) this.downloadJsonExport(exportObj);
        }
      } else {
        console.warn('⚠️ XLSX not available. Excel file could not be created for local download or Google Drive upload.');
        if (!isSnapshot && options.localDownload !== false) this.downloadJsonExport(exportObj);
      }
    } catch (error) {
      console.error('Failed to save/export experiment data:', error);
    }
  }

  async startSinglePlayerMode(experimentType) {
    // Configure for human-AI mode
    GameConfigUtils.setPlayerType(2, CONFIG.multiplayer.fallbackAIType || 'rl_joint');

    // Set player info for single player (always player 0 - red)
    this.uiManager.setPlayerInfo(0, 'human-ai');

    // Show main UI
    this.uiManager.showMainScreen();

    // Start experiment sequence
    await this.experimentManager.startExperimentSequence([experimentType]);
  }

  async startMultiplayerMode(experimentType, roomId) {
    // Configure for human-human mode
    CONFIG.game.players.player2.type = 'human';

    // Show lobby screen
    this.uiManager.showLobbyScreen();

    try {
      // Join or create room
      const room = await this.networkManager.joinRoom({
        roomId,
        gameMode: 'human-human',
        experimentType
      });

      console.log('Joined room:', room);

      // Update UI with room info
      this.uiManager.updateLobbyInfo(room);

    } catch (error) {
      console.error('Failed to join room:', error);
      this.uiManager.showError('Failed to join game room. Please try again.');
    }
  }

  setupNetworkEventHandlers() {
    if (!this.networkManager) return;

    // Room events
    this.networkManager.on('room-joined', (data) => {
      console.log('Room joined:', data);
      if (data && data.roomId) {
        this.currentRoomId = data.roomId;
        this.lastRoomId = data.roomId;
        // Expose room id and a deterministic session seed for client-side sync logic
        try {
          window.__ROOM_ID__ = data.roomId;
          const seedStr = String(data.roomId || '');
          let hash = 0;
          for (let i = 0; i < seedStr.length; i++) {
            hash = ((hash << 5) - hash) + seedStr.charCodeAt(i);
            hash |= 0;
          }
          window.__SESSION_SEED__ = Math.abs(hash);
        } catch (_) { /* ignore */ }
      }

      // Do NOT emit 'partner-connected' here — this fires even when alone.
      // Wait for 'player-joined' event (emitted to others) to signal a partner is present.

      // Set preliminary playerIndex as soon as possible for UI/timeline (before game-started)
      // Prefer server-provided host flag when available
      try {
        if (typeof data.isHost === 'boolean') {
          this.playerIndex = data.isHost ? 0 : 1;
        }
        // Propagate to UI and timeline so color labels render correctly in early stages
        if (this.useTimelineFlow) {
          this.uiManager.setPlayerInfo(this.playerIndex, data.gameMode || 'human-human');
          if (this.timelineManager) this.timelineManager.setPlayerInfo(this.playerIndex, data.gameMode || 'human-human');
        }
      } catch (_) { /* ignore */ }

      if (!this.useTimelineFlow) {
        // Legacy flow
        this.uiManager.updateLobbyInfo(data);
      }

      this.recordDataCheckpoint('room_joined', {
        roomId: data?.roomId || null,
        roomGameMode: data?.gameMode || null,
        roomExperimentType: data?.experimentType || null,
        roomEventId: data?.eventId || null,
        isHost: data?.isHost ?? null,
        playerCount: Array.isArray(data?.players) ? data.players.length : null,
        players: data?.players || []
      }, { priority: 'high' });
    });

    this.networkManager.on('player-joined', (data) => {
      console.log('Player joined:', data);

      if (this.useTimelineFlow && this.timelineManager) {
        // Notify timeline about partner presence for the other player
        this.timelineManager.emit('partner-connected', data);
      } else {
        // Legacy flow
        this.uiManager.updatePlayerList(data.players);
      }
    });

    // When room becomes full, notify both players with a synchronized timestamp
    this.networkManager.on('room-full', (data) => {
      console.log('Room is full - both players connected:', data);
      // Derive player index from player list and my socket id to update UI promptly
      try {
        const myId = this.networkManager?.socket?.id;
        const idx = Array.isArray(data?.players) ? data.players.findIndex(p => p.id === myId) : -1;
        if (idx === 0 || idx === 1) {
          this.playerIndex = idx;
          if (this.useTimelineFlow) {
            this.uiManager.setPlayerInfo(this.playerIndex, data.gameMode || 'human-human');
            if (this.timelineManager) this.timelineManager.setPlayerInfo(this.playerIndex, data.gameMode || 'human-human');
          }
        }
      } catch (_) { /* ignore */ }
      if (this.useTimelineFlow && this.timelineManager) {
        this.timelineManager.emit('partner-connected', data);
      }

      this.recordDataCheckpoint('room_full', {
        roomId: data?.roomId || null,
        roomGameMode: data?.gameMode || null,
        roomExperimentType: data?.experimentType || null,
        roomEventId: data?.eventId || null,
        connectedAt: data?.connectedAt || Date.now(),
        players: data?.players || []
      }, { priority: 'high' });
    });

    this.networkManager.on('player-disconnected', (data) => {
      console.log('Player disconnected:', data);

      if (!this.shouldApplyPartnerFallbackNow()) {
        console.log('Ignoring partner disconnect outside an active 2P game');
        if (!this.useTimelineFlow) {
          this.uiManager.updatePlayerList(data.players);
        }
        return;
      }

      this.stopInactivityTracking();
      this.clearKidWaitingForTeammateResponse();

      if (this.useTimelineFlow) {
        // Switch to AI partner and continue via timeline
        console.log('Partner disconnected during timeline flow - switching to AI');
        const fallbackType = (CONFIG?.multiplayer?.fallbackAIType) || 'rl_joint';
        // Determine which player index disconnected (0 or 1)
        let discIdx = null;
        try {
          const gs = this.gameConfig; // set on 'game-started'
          if (gs && Array.isArray(gs.players)) {
            discIdx = gs.players.findIndex(p => p.id === data?.playerId);
          }
        } catch (_) { /* noop */ }
        // Default to the opposite of me if unknown
        if (discIdx !== 0 && discIdx !== 1) {
          discIdx = (this.playerIndex === 0) ? 1 : 0;
        }
        const aiPlayerNumber = discIdx + 1;
        // Update config + managers
        try {
          this.experimentManager?.activateAIFallback?.(fallbackType, aiPlayerNumber);
        } catch (_) { /* noop */ }
        // Best-effort: ensure exact GPT model cached before recording
        try { this.experimentManager?.logCurrentAIModel?.(); } catch (_) { /* noop */ }
        // Record fallback event for export (no UI message)
        try {
          this.gameStateManager?.recordPartnerFallback?.({ reason: 'disconnect', stage: 'in-game', at: Date.now(), fallbackAIType: fallbackType });
          this.timelineManager?.recordKidMatchFallback?.('disconnect', fallbackType);
        } catch (_) { /* noop */ }
        // Post-upgrade in case model resolved after recording
        try { this.experimentManager?.logCurrentAIModel?.(); } catch (_) { /* noop */ }
        try {
          this.uiManager.setPlayerInfo(this.playerIndex, 'human-ai');
        } catch (_) { /* noop */ }
        try {
          if (this.timelineManager) {
            this.timelineManager.gameMode = 'human-ai';
            // Nudge current waiting/match stages if applicable
            this.timelineManager.emit('partner-connected', { connectedAt: Date.now(), players: data?.players || [] });
            this.timelineManager.emit('all-players-ready', { gameMode: 'human-ai' });
          }
        } catch (_) { /* noop */ }
      } else {
        // Legacy flow
        this.uiManager.updatePlayerList(data.players);
        // Switch to AI in legacy mode as well
        const fallbackType = (CONFIG?.multiplayer?.fallbackAIType) || 'rl_joint';
        let discIdx = null;
        try {
          const gs = this.gameConfig;
          if (gs && Array.isArray(gs.players)) {
            discIdx = gs.players.findIndex(p => p.id === data?.playerId);
          }
        } catch (_) { /* noop */ }
        if (discIdx !== 0 && discIdx !== 1) {
          discIdx = (this.playerIndex === 0) ? 1 : 0;
        }
        const aiPlayerNumber = discIdx + 1;
        try {
          this.experimentManager?.activateAIFallback?.(fallbackType, aiPlayerNumber);
        } catch (_) { /* noop */ }
        // Best-effort: ensure exact GPT model cached before recording
        try { this.experimentManager?.logCurrentAIModel?.(); } catch (_) { /* noop */ }
        // Record fallback event for export (no UI message)
        try {
          this.gameStateManager?.recordPartnerFallback?.({ reason: 'disconnect', stage: 'in-game', at: Date.now(), fallbackAIType: fallbackType });
          this.timelineManager?.recordKidMatchFallback?.('disconnect', fallbackType);
        } catch (_) { /* noop */ }
        // Post-upgrade in case model resolved after recording
        try { this.experimentManager?.logCurrentAIModel?.(); } catch (_) { /* noop */ }
      }
    });

    // Handle player ready status updates
    this.networkManager.on('player-ready-status', (data) => {
      console.log('Player ready status update:', data);

      if (this.useTimelineFlow && this.timelineManager) {
        // Check if all players are ready based on the updated player list
        const allReady = data.players && data.players.every(p => p.isReady);
        console.log(`All players ready: ${allReady}`, data.players);

        if (allReady) {
          // Only emit all-players-ready if we haven't already done so
          console.log('🎮 All players ready - emitting to timeline');
          this.timelineManager.emit('all-players-ready', {
            gameMode: 'human-human',
            players: data.players
          });
        }
      } else {
        // Legacy flow - update lobby info
        this.uiManager.updatePlayerReadyStatus(data.players);
      }
    });

    this.networkManager.on('kid-start-ready-status', (data) => {
      console.log('Kid start ready status update:', data);
      if (this.useTimelineFlow && this.timelineManager) {
        this.timelineManager.emit('kid-start-ready-status', data);
      }
    });

    // Game events
    this.networkManager.on('game-started', (config) => {
      console.log('Game started:', config);
      this.gameConfig = config;

      // Find this player's index in the config
      const mySocketId = this.networkManager.socket.id;
      const myPlayerConfig = config.players.find(p => p.id === mySocketId);
      if (myPlayerConfig) {
        this.playerIndex = myPlayerConfig.playerIndex;
        console.log(`I am player ${this.playerIndex + 1} (${this.playerIndex === 0 ? 'red' : 'orange'})`);
        // Mark host (playerIndex 0) for client-coordinated actions like new-goal broadcast
        try {
          window.__PLAYER_INDEX__ = this.playerIndex;
          window.__IS_HOST__ = (this.playerIndex === 0);
        } catch (_) { /* ignore */ }
      }

      if (this.useTimelineFlow) {
        // Set player info for timeline flow
        this.uiManager.setPlayerInfo(this.playerIndex, config.gameMode);
        this.timelineManager.setPlayerInfo(this.playerIndex, config.gameMode);
        // Notify timeline that both players are ready
        this.timelineManager.emit('all-players-ready', config);
      } else {
        // Legacy networked game flow
        this.startNetworkedGame(config);
      }
    });

    this.networkManager.on('player-action', (data) => {
      console.log('Player action received:', data);
      this.handleRemotePlayerAction(data);
    });

    this.networkManager.on('game-state-update', (gameState) => {
      console.log('Game state update received');

      if (this.isSinglePlayerExperimentState() || this.isSinglePlayerExperimentState(gameState)) {
        console.log('Ignoring remote game state during local single-player warmup');
        return;
      }

      if (!this.isNetworkPayloadForCurrentTrial(gameState, 'game-state-update', { requireTrialSequenceId: true })) {
        return;
      }

      // Once AI takes over, delayed human packets must not roll back its state.
      if (this.gameStateManager.trialData?.partnerFallbackOccurred) return;

      // Check if we're in human-human real-time mode
      const isHumanHuman = CONFIG.game.players.player1.type === 'human' &&
                           CONFIG.game.players.player2.type === 'human';
      const isSyncTurns = GameConfigUtils.isSynchronizedHumanTurnsEnabled(gameState?.experimentType);

      // In real-time mode, only sync state periodically to avoid conflicts
      if (isHumanHuman && !isSyncTurns) {
        // Force-apply remote state if it introduces a new goal we don't have yet
        try {
          const localGoalsLen = (() => {
            try { return (this.gameStateManager?.getCurrentState?.()?.currentGoals || []).length; } catch (_) { return 0; }
          })();
          const remoteGoalsLen = Array.isArray(gameState?.currentGoals) ? gameState.currentGoals.length : 0;
          const hasNewGoalOnRemote = remoteGoalsLen > localGoalsLen;
          if (hasNewGoalOnRemote) {
            console.log('🎯 Detected new goal on remote — forcing immediate sync');
            this.gameStateManager.syncState(gameState);
            this.uiManager.updateGameDisplay(this.gameStateManager.getCurrentState());
            this.gameStateManager.markStateSynced();
            return; // Skip throttling path for goal updates
          }
        } catch (_) { /* noop */ }

        // 🔧 FIX: More conservative sync conditions to prevent position rollback
        const canSync = this.gameStateManager.shouldSyncState();
        const hasRecentLocalMoves = this.gameStateManager.hasRecentLocalMoves();

        // Only sync if enough time has passed AND we don't have very recent local moves
        if (canSync && !hasRecentLocalMoves) {
          console.log('🔄 Syncing remote state (no recent local moves)');
          this.gameStateManager.syncState(gameState);
          this.uiManager.updateGameDisplay(this.gameStateManager.getCurrentState());
          this.gameStateManager.markStateSynced();
        } else if (hasRecentLocalMoves) {
          console.log('⏸️ Skipping sync - recent local moves detected');
        }
      } else {
        // Normal state sync for other modes
        this.gameStateManager.syncState(gameState);
        this.uiManager.updateGameDisplay(this.gameStateManager.getCurrentState());

        // Clear pending moves for synchronized turns
        if (isSyncTurns) {
          this._hhSync.pendingMoves[0] = null;
          this._hhSync.pendingMoves[1] = null;
          this.clearKidWaitingForTeammateResponse();
        }
      }
    });

    // Trial completion broadcast from server (ensure both clients advance)
    this.networkManager.on('trial-completed', (payload) => {
      try {
        // Server wraps the canonical payload as { playerId, trialData }
        const canonical = (payload && payload.trialData) ? payload.trialData : (payload || {});
        this.handleRemoteTrialCompleted(canonical);
      } catch (e) {
        console.warn('Error handling trial-completed event:', e);
      }
    });

    // Error handling
    this.networkManager.on('error', (error) => {
      console.error('Network error:', error);
      if (error.type === 'connection_lost' && error.canRetry) {
        // Show retry option for connection lost errors
        this.uiManager.showConnectionLostError(error.message, () => {
          this.retryConnection();
        });
      } else {
        this.uiManager.showError(error.message);
      }
    });

    this.networkManager.on('disconnect', () => {
      console.log('Disconnected from server');

      // Stop real-time synchronization on disconnect
      this.stopRealTimeSync();

      // Show reconnection UI
      this.uiManager.showConnectionLostError('Connection lost. Attempting to reconnect...', () => {
        this.retryConnection();
      });
    });

    // Handle reconnection events
    this.networkManager.on('reconnecting', (data) => {
      this.uiManager.showReconnectingMessage(`Reconnecting... (${data.attempt}/${data.maxAttempts})`);
    });
  }

  setupUIEventHandlers() {
    // Player ready button
    this.uiManager.on('player-ready', () => {
      if (this.networkManager) {
        this.networkManager.setPlayerReady();
      }
    });

    // Game actions
    this.uiManager.on('player-move', async (direction) => {
      if (this.gameStateManager.trialData?._finalized) return;
      // Always allow free movement in single-player experiments (1P1G, 1P2G)
      try {
        const state = this.gameStateManager?.getCurrentState?.();
        const expType = state?.experimentType || '';
        const isTwoPlayerExperiment = String(expType).includes('2P');
        const hasTwoPlayersInState = !!(state?.player1 && state?.player2);
        if (!isTwoPlayerExperiment || !hasTwoPlayersInState) {
          // In 1P games (or before 2P players are fully set), ignore any sync logic
          this.handlePlayerMove(direction);
          return;
        }
      } catch (_) { /* fall through to original logic */ }

      // If player2 is AI/GPT and synchronized moves are enabled, delegate to ExperimentManager
      // Determine if the other player (not me) is AI/GPT
      const otherIdx = (this.playerIndex === 0) ? 1 : 0;
      const otherType = CONFIG.game?.players?.[otherIdx === 0 ? 'player1' : 'player2']?.type;
      const sync = CONFIG.game?.agent?.synchronizedMoves;
      const isAIPartner = otherType !== 'human';

      // Human-human synchronized turns: intercept and coordinate
      const hhSyncEnabled = GameConfigUtils.isSynchronizedHumanTurnsEnabled(this.gameStateManager?.getCurrentState?.()?.experimentType);
      const inNetworkedPlay = !!(this.networkManager && this.networkManager.isConnected);
      const isHumanHuman = !isAIPartner && inNetworkedPlay;
      if (hhSyncEnabled && isHumanHuman) {
        try {
          await this.handleHumanHumanSynchronizedMove(direction);
        } catch (e) {
          console.warn('HH sync move failed, falling back to immediate move:', e?.message || e);
          this.handlePlayerMove(direction);
        }
        return;
      }

      if (isAIPartner && sync && this.experimentManager?.handleSynchronizedMove) {
        try {
          await this.experimentManager.handleSynchronizedMove(direction);
        } catch (e) {
          console.warn('Synchronized move failed, falling back to local move:', e?.message || e);
          this.handlePlayerMove(direction);
        }
      } else {
        this.handlePlayerMove(direction);
      }
    });

    // Experiment controls
    this.uiManager.on('start-experiment', (experimentType) => {
      this.experimentManager.startExperiment(experimentType);
    });

    this.uiManager.on('restart-experiment', () => {
      this.experimentManager.restart();
    });
  }

  async startNetworkedGame(config) {
    // Set player info in UI manager
    this.uiManager.setPlayerInfo(this.playerIndex, config.gameMode);

    // Set player info in timeline manager if using timeline flow
    if (this.timelineManager) {
      this.timelineManager.setPlayerInfo(this.playerIndex, config.gameMode);
    }

    // Hide lobby, show game
    this.uiManager.showGameScreen();

    // Start real-time synchronization if in human-human mode
    this.startRealTimeSync();

    // Configure multiplayer experiment
    await this.experimentManager.startMultiplayerExperiment(config);
  }

  startRealTimeSync() {
    // Check if we need real-time synchronization
    const isHumanHuman = CONFIG.game.players.player1.type === 'human' &&
                         CONFIG.game.players.player2.type === 'human';

    if (!isHumanHuman) return;

    // Start periodic state synchronization to ensure consistency
    this._rtSync.syncInterval = setInterval(() => {
      if (this.networkManager && this.networkManager.isConnected) {
        // Send periodic state sync to maintain consistency
        if (this.gameStateManager.shouldSyncState()) {
          this.networkManager.syncGameState(this.gameStateManager.getCurrentState());
          this.gameStateManager.markStateSynced();
        }
      }
    }, CONFIG.multiplayer.realTimeMovement.stateSyncInterval);

    console.log('Real-time synchronization started');
  }

  stopRealTimeSync() {
    if (this._rtSync.syncInterval) {
      clearInterval(this._rtSync.syncInterval);
      this._rtSync.syncInterval = null;
    }

    // Clear real-time sync state
    if (this.gameStateManager && this.gameStateManager.clearRealTimeSync) {
      this.gameStateManager.clearRealTimeSync();
    }

    console.log('Real-time synchronization stopped');
  }

  isSinglePlayerExperimentState(gameState = null) {
    const state = gameState || this.gameStateManager?.getCurrentState?.();
    const experimentType = String(state?.experimentType || '');
    return experimentType.startsWith('1P');
  }

  getCurrentTrialNetworkContext() {
    const state = this.gameStateManager?.getCurrentState?.() || {};
    return {
      experimentType: state.experimentType || null,
      experimentIndex: state.experimentIndex ?? null,
      trialIndex: state.trialIndex ?? null,
      trialSequenceId: state.trialSequenceId || null
    };
  }

  isNetworkPayloadForCurrentTrial(payload = {}, label = 'network payload', options = {}) {
    const current = this.gameStateManager?.getCurrentState?.();
    if (!current || !payload) return true;

    const remoteState = payload.gameState || payload.trialData || payload;
    const currentSequenceId = current.trialSequenceId || null;
    const remoteSequenceId = remoteState.trialSequenceId || payload.trialSequenceId || null;

    if (options.requireTrialSequenceId && currentSequenceId && !remoteSequenceId) {
      console.log(`Ignoring stale ${label}: missing current trial sequence id`);
      return false;
    }

    const remoteExperimentType = remoteState.experimentType || payload.experimentType || null;
    const currentExperimentType = current.experimentType || null;
    if (remoteExperimentType && currentExperimentType && remoteExperimentType !== currentExperimentType) {
      console.log(`Ignoring stale ${label}: experiment ${remoteExperimentType} does not match current ${currentExperimentType}`);
      return false;
    }

    const remoteTrialIndex = remoteState.trialIndex ?? payload.trialIndex;
    const currentTrialIndex = current.trialIndex;
    if (
      remoteTrialIndex !== undefined &&
      remoteTrialIndex !== null &&
      currentTrialIndex !== undefined &&
      currentTrialIndex !== null &&
      Number(remoteTrialIndex) !== Number(currentTrialIndex)
    ) {
      console.log(`Ignoring stale ${label}: trial ${remoteTrialIndex} does not match current ${currentTrialIndex}`);
      return false;
    }

    const remoteExperimentIndex = remoteState.experimentIndex ?? payload.experimentIndex;
    const currentExperimentIndex = current.experimentIndex;
    if (
      remoteExperimentIndex !== undefined &&
      remoteExperimentIndex !== null &&
      currentExperimentIndex !== undefined &&
      currentExperimentIndex !== null &&
      Number(remoteExperimentIndex) !== Number(currentExperimentIndex)
    ) {
      console.log(`Ignoring stale ${label}: game ${remoteExperimentIndex} does not match current ${currentExperimentIndex}`);
      return false;
    }

    if (remoteSequenceId && currentSequenceId && remoteSequenceId !== currentSequenceId) {
      console.log(`Ignoring stale ${label}: sequence ${remoteSequenceId} does not match current ${currentSequenceId}`);
      return false;
    }

    return true;
  }

  isTwoPlayerExperimentState(gameState = null) {
    const state = gameState || this.gameStateManager?.getCurrentState?.();
    const experimentType = String(state?.experimentType || '');
    return experimentType.includes('2P');
  }

  shouldApplyPartnerFallbackNow() {
    return this.isTwoPlayerExperimentState() &&
      !this.gameStateManager?.trialData?._finalized &&
      CONFIG.game.players.player1.type === 'human' &&
      CONFIG.game.players.player2.type === 'human';
  }

  isKidKidSynchronizedTurnState() {
    const state = this.gameStateManager?.getCurrentState?.();
    const experimentType = String(state?.experimentType || '');
    const isHumanHuman = CONFIG.game.players.player1.type === 'human' &&
                         CONFIG.game.players.player2.type === 'human';
    return !!(
      CONFIG?.kids?.enabled &&
      isHumanHuman &&
      experimentType.includes('2P') &&
      GameConfigUtils.isSynchronizedHumanTurnsEnabled(experimentType)
    );
  }

  scheduleKidWaitingForTeammateResponse() {
    this.clearKidWaitingForTeammateResponse();
    if (this.isKidKidSynchronizedTurnState()) {
      this._hhSync.waitingMessageTimer = setTimeout(() => {
        this._hhSync.waitingMessageTimer = null;
        if (this.isKidKidSynchronizedTurnState() && this._hhSync.pendingMoves?.[this.playerIndex]) {
          this.uiManager.showGameStatus('Waiting for your teammate...', 'info');
        }
      }, this._hhSync.waitingMessageDelayMs);
    }
  }

  clearKidWaitingForTeammateResponse() {
    if (this._hhSync?.waitingMessageTimer) {
      clearTimeout(this._hhSync.waitingMessageTimer);
      this._hhSync.waitingMessageTimer = null;
    }
    if (CONFIG?.kids?.enabled) {
      this.uiManager.showGameStatus('', 'info');
    }
  }

  handleSinglePlayerLocalMove(direction) {
    const timestamp = Date.now();
    const moveResult = this.gameStateManager.processPlayerMove(1, direction, 0);

    if (!moveResult.success) {
      if (moveResult.reason !== 'already_at_goal') {
        console.warn('Single-player move rejected:', moveResult.reason);
      }
      return;
    }

    this.uiManager.updateGameDisplay(this.gameStateManager.getCurrentState());

    if (moveResult.trialComplete) {
      this.handleTrialComplete({
        ...moveResult,
        playerIndex: 0,
        timestamp
      });
    }
  }

  handlePlayerMove(direction) {
    if (this.isSinglePlayerExperimentState()) {
      this.handleSinglePlayerLocalMove(direction);
      return;
    }

    // Use the correct player index (1-based for game logic, but add 1 since processPlayerMove expects 1 or 2)
    const playerNumber = this.playerIndex + 1; // Convert 0,1 to 1,2
    const timestamp = Date.now();

    // Check if we're in human-human real-time mode
    const isHumanHuman = this.networkManager && this.networkManager.isConnected &&
                         CONFIG.game.players.player1.type === 'human' &&
                         CONFIG.game.players.player2.type === 'human';

    const isSyncTurns = GameConfigUtils.isSynchronizedHumanTurnsEnabled(
      this.gameStateManager?.getCurrentState?.()?.experimentType
    );

    // Use real-time movement system for human-human free movement
    if (isHumanHuman && !isSyncTurns) {
      // Process move with real-time synchronization
      const moveResult = this.gameStateManager.processPlayerMoveRealTime(
        playerNumber,
        direction,
        timestamp,
        true, // isLocal
        this.playerIndex // currentPlayerIndex (0 or 1)
      );

      if (!moveResult.success) {
        if (moveResult.reason === 'throttled') {
          // Silently ignore throttled moves
          return;
        }
        console.warn('Move rejected:', moveResult.reason);
        return;
      }

      // Update UI immediately for local moves
      this.uiManager.updateGameDisplay(this.gameStateManager.getCurrentState());

      // Send move with timestamp to network
      if (this.networkManager.isConnected) {
        this.networkManager.sendGameAction({
          type: 'move',
          direction: direction,
          playerIndex: this.playerIndex,
          timestamp: timestamp,
          moveId: moveResult.moveId,
          ...this.getCurrentTrialNetworkContext()
        });

        // Sync full state periodically to ensure consistency
        if (this.gameStateManager.shouldSyncState()) {
          this.networkManager.syncGameState(this.gameStateManager.getCurrentState());
          this.gameStateManager.markStateSynced();
        }
      }

      // Check for trial completion
      if (moveResult.trialComplete) {
        this.handleTrialComplete(moveResult);
      }

      return;
    }

    // Original synchronous processing for other modes
    const moveResult = this.gameStateManager.processPlayerMove(playerNumber, direction, this.playerIndex);

    // Send to network if in multiplayer mode
    if (this.networkManager && this.networkManager.isConnected) {
      this.networkManager.sendGameAction({
        type: 'move',
        direction,
        playerIndex: this.playerIndex,
        timestamp: timestamp,
        ...this.getCurrentTrialNetworkContext()
      });
    }

    // Update UI
    this.uiManager.updateGameDisplay(this.gameStateManager.getCurrentState());

    // Check for trial completion
    if (moveResult.trialComplete) {
      this.handleTrialComplete(moveResult);
    }
  }

  handleRemotePlayerAction(data) {
    if (this.gameStateManager.trialData?._finalized || this.gameStateManager.trialData?.partnerFallbackOccurred) return;
    const { action } = data;

    if (this.isSinglePlayerExperimentState()) {
      console.log('Ignoring remote player action during local single-player warmup');
      return;
    }

    if (action.type === 'move') {
      if (!this.isNetworkPayloadForCurrentTrial(action, 'player move', { requireTrialSequenceId: true })) {
        return;
      }

      // Determine which player this action is from (opposite of local player)
      const remotePlayerNumber = action.playerIndex + 1; // Convert 0,1 to 1,2

      // Only process if it's not from the same player (avoid duplicate processing)
      if (action.playerIndex !== this.playerIndex) {
        console.log('🎮 Received partner move from player', action.playerIndex, 'direction:', action.direction);
        // Update partner last move time for inactivity tracking
        this.updatePartnerLastMoveTime();

        // Check if we're in human-human real-time mode
        const isHumanHuman = CONFIG.game.players.player1.type === 'human' &&
                             CONFIG.game.players.player2.type === 'human';

        const isSyncTurns = GameConfigUtils.isSynchronizedHumanTurnsEnabled(
          this.gameStateManager?.getCurrentState?.()?.experimentType
        );

        let moveResult;

        // Use real-time movement system for human-human free movement
        if (isHumanHuman && !isSyncTurns) {
          // Process remote move immediately with throttling
          moveResult = this.gameStateManager.processPlayerMoveRealTime(
            remotePlayerNumber,
            action.direction,
            action.timestamp || Date.now(),
            false, // isLocal = false
            action.playerIndex // currentPlayerIndex from remote player (0 or 1)
          );
        } else {
          // Original synchronous processing for other modes
          moveResult = this.gameStateManager.processPlayerMove(remotePlayerNumber, action.direction, action.playerIndex);
        }

        // Update UI immediately for synchronous processing or optimistic updates
        this.uiManager.updateGameDisplay(this.gameStateManager.getCurrentState());

        // Check for trial completion
        if (moveResult && moveResult.trialComplete) {
          this.handleTrialComplete(moveResult);
        }
      }
      return;
    }

    // Human-human synchronized turns: collect partner's proposed move
    if (action.type === 'proposed-move') {
      const hhSyncEnabled = GameConfigUtils.isSynchronizedHumanTurnsEnabled(this.gameStateManager?.getCurrentState?.()?.experimentType);
      if (!hhSyncEnabled) return;
      if (!this.isNetworkPayloadForCurrentTrial(action, 'proposed move', { requireTrialSequenceId: true })) {
        return;
      }
      const isHost = !!(typeof window !== 'undefined' && window.__IS_HOST__);
      const fromIdx = action.playerIndex;
      if (fromIdx === this.playerIndex) return;
      this.updatePartnerLastMoveTime();
      // Ignore proposed moves from a player who already reached a goal
      try {
        const state = this.gameStateManager?.getCurrentState?.();
        const pos = (fromIdx === 0) ? state?.player1 : state?.player2;
        const atGoal = GameHelpers?.isGoalReached?.(pos, state?.currentGoals || []) === true;
        this._hhSync.pendingMoves[fromIdx] = atGoal ? null : action.direction;
      } catch (_) {
        this._hhSync.pendingMoves[fromIdx] = action.direction;
      }

      // Host resolves the turn when both moves are present
      if (isHost) {
        this.tryResolveHumanHumanTurn();
      }
    }
  }

  async handleHumanHumanSynchronizedMove(direction) {
    // If I've already reached a goal, ignore further movement input
    try {
      const state = this.gameStateManager?.getCurrentState?.();
      const meNumber = this.playerIndex + 1; // 1 or 2
      const mePos = (meNumber === 1) ? state?.player1 : state?.player2;
      const atGoal = GameHelpers?.isGoalReached?.(mePos, state?.currentGoals || []) === true;
      if (atGoal) {
        return; // do not allow further moves for a player who already reached a goal
      }
    } catch (_) { /* fall through if state unavailable */ }

    // Store my proposed move
    this._hhSync.pendingMoves[this.playerIndex] = direction;
    this.scheduleKidWaitingForTeammateResponse();

    // Broadcast proposed move to partner
    if (this.networkManager && this.networkManager.isConnected) {
      this.networkManager.sendGameAction({
        type: 'proposed-move',
        direction,
        playerIndex: this.playerIndex,
        timestamp: Date.now(),
        ...this.getCurrentTrialNetworkContext()
      });
    }

    // If host, attempt to resolve immediately
    const isHost = !!(typeof window !== 'undefined' && window.__IS_HOST__);
    if (isHost) {
      this.tryResolveHumanHumanTurn();
    }
  }

  tryResolveHumanHumanTurn() {
    if (this.gameStateManager.trialData?._finalized) return;
    // Pending proposed moves
    const m0 = this._hhSync.pendingMoves[0];
    const m1 = this._hhSync.pendingMoves[1];

    // Determine goal states for both players
    let p1AtGoal = false;
    let p2AtGoal = false;
    try {
      const state = this.gameStateManager?.getCurrentState?.();
      p1AtGoal = GameHelpers?.isGoalReached?.(state?.player1, state?.currentGoals || []) === true;
      p2AtGoal = GameHelpers?.isGoalReached?.(state?.player2, state?.currentGoals || []) === true;
    } catch (_) { /* default false */ }

    // If both already at goal, nothing to resolve
    if (p1AtGoal && p2AtGoal) {
      this._hhSync.pendingMoves[0] = null;
      this._hhSync.pendingMoves[1] = null;
      this.clearKidWaitingForTeammateResponse();
      return;
    }

    // Decide required moves based on who has reached a goal
    let applyM0 = null;
    let applyM1 = null;

    if (!p1AtGoal && !p2AtGoal) {
      // Both active: require both moves
      if (!m0 || !m1) return;
      applyM0 = m0;
      applyM1 = m1;
    } else if (p1AtGoal && !p2AtGoal) {
      // Only player 2 active: require only p2 move
      if (!m1) return;
      applyM0 = null;
      applyM1 = m1;
    } else if (!p1AtGoal && p2AtGoal) {
      // Only player 1 active: require only p1 move
      if (!m0) return;
      applyM0 = m0;
      applyM1 = null;
    }

    // Apply synchronized step (one or both moves). Step count increments once.
    const result = this.gameStateManager.processSynchronizedMoves(applyM0, applyM1);
    // Redraw
    this.uiManager.updateGameDisplay(this.gameStateManager.getCurrentState());
    // Include the authoritative recording at every resolved turn, so a guest
    // can retain the human segment if the host disconnects before completion.
    if (this.networkManager && this.networkManager.isConnected) {
      this.networkManager.syncGameState(this.gameStateManager.getSynchronizedRecordingState());
    }
    // Clear pending moves
    this._hhSync.pendingMoves[0] = null;
    this._hhSync.pendingMoves[1] = null;
    this.clearKidWaitingForTeammateResponse();

    if (result?.trialComplete) {
      this.handleTrialComplete(result);
    }
  }

  handleTrialComplete(result) {
    // Prevent duplicate handling on host
    if (this._trialCompleteHandled) return;
    this._trialCompleteHandled = true;

    // Build canonical, authoritative completion payload from local state
    const gameState = this.gameStateManager.getCurrentState();
    const trialData = this.gameStateManager.getCurrentTrialData();

    let success = false;
    try {
      const expType = String(gameState?.experimentType || '');
      if (expType.startsWith('1P')) {
        const p1 = gameState.player1;
        success = !!GameHelpers.isGoalReached(p1, gameState.currentGoals);
      } else {
        // 2P experiments: deterministically recompute from final positions/goals
        success = !!GameHelpers.didBothPlayersReachSameGoal(gameState);
      }
    } catch (_) { /* keep default */ }

    const finalPayload = {
      ...result,
      success: !!success,
      trialComplete: true,
      trialData,
      gameState
    };

    // Send completion to network only for shared 2P games. Warmups are local-only.
    if (!this.isSinglePlayerExperimentState(gameState) && this.networkManager && this.networkManager.isConnected) {
      if (this.isKidKidSynchronizedTurnState()) {
        finalPayload.synchronizedTurn = {
          stepCount: this.gameStateManager.stepCount,
          elapsedMs: Date.now() - this.gameStateManager.gameStartTime
        };
      }
      this.networkManager.sendTrialComplete(finalPayload);
    }

    // Route to experiment manager (timeline-aware)
    if (this.experimentManager?.handleTimelineTrialComplete && this.timelineManager) {
      this.experimentManager.handleTimelineTrialComplete(finalPayload);
    } else {
      this.experimentManager.handleTrialComplete(finalPayload);
    }
  }

  handleRemoteTrialCompleted(payload) {
    if (this.gameStateManager.trialData?._finalized || this.gameStateManager.trialData?.partnerFallbackOccurred) return;
    if (
      this.isSinglePlayerExperimentState() ||
      this.isSinglePlayerExperimentState(payload?.gameState)
    ) {
      console.log('Ignoring remote trial completion during local single-player warmup');
      return;
    }

    if (!this.isNetworkPayloadForCurrentTrial(payload, 'trial completion', { requireTrialSequenceId: true })) {
      return;
    }

    // Partner-triggered trial completion: ensure we also advance once
    if (this._trialCompleteHandled) return;
    this._trialCompleteHandled = true;

    try {
      // Clear any pending human-human synchronized moves
      if (this._hhSync && this._hhSync.pendingMoves) {
        this._hhSync.pendingMoves[0] = null;
        this._hhSync.pendingMoves[1] = null;
        this.clearKidWaitingForTeammateResponse();
      }

      // Apply canonical end-of-trial state for consistency
      if (payload.synchronizedTurn && payload.trialData && this.isKidKidSynchronizedTurnState()) {
        this.gameStateManager.syncState({
          ...payload.gameState,
          synchronizedRecording: { ...payload.synchronizedTurn, trialData: payload.trialData }
        });
      } else {
        if (payload.gameState) this.gameStateManager.syncState(payload.gameState);
        if (payload.trialData) {
          this.gameStateManager.trialData = { ...this.gameStateManager.trialData, ...payload.trialData };
        }
      }

      // Update UI once with the final state
      this.uiManager.updateGameDisplay(this.gameStateManager.getCurrentState());

      // Proceed via timeline-aware handler to avoid recomputation
      if (this.experimentManager?.handleTimelineTrialComplete && this.timelineManager) {
        this.experimentManager.handleTimelineTrialComplete(payload);
      } else {
        this.experimentManager.handleTrialComplete(payload);
      }
    } catch (e) {
      console.warn('Error applying remote trial completion:', e);
      // Fallback: proceed with local completion path
      if (this.experimentManager?.handleTimelineTrialComplete && this.timelineManager) {
        this.experimentManager.handleTimelineTrialComplete(payload || {});
      } else {
        this.experimentManager.handleTrialComplete(payload || {});
      }
    }
  }

  async retryConnection() {
    if (this.networkManager) {
      console.log('Attempting to reconnect...');
      try {
        const success = await this.networkManager.retryConnection();
        if (success) {
          this.uiManager.showSuccessMessage('Reconnected successfully!');
          // Rejoin room if we were in a room
          if (this.currentRoomId) {
            await this.networkManager.joinRoom({ roomId: this.currentRoomId });
          }
        } else {
          this.uiManager.showError('Reconnection failed. Please refresh the page.');
        }
      } catch (error) {
        console.error('Reconnection error:', error);
        this.uiManager.showError('Reconnection failed. Please refresh the page.');
      }
    }
  }

  activateAIFallbackForExperiment(experimentType) {
    console.log(`🤖 Activating AI fallback for experiment: ${experimentType}`);

    const fallbackType = (CONFIG?.multiplayer?.fallbackAIType) || 'rl_joint';

    // Determine which player index should be AI (opposite of local player)
    const aiPlayerNumber = (this.playerIndex === 0) ? 2 : 1;

    // Update config to use AI fallback
    GameConfigUtils.setPlayerType(aiPlayerNumber, fallbackType);

    // Update timeline mode
    this.timelineManager.gameMode = 'human-ai';

    // Activate AI fallback in experiment manager
    try {
      this.experimentManager?.activateAIFallback?.(fallbackType, aiPlayerNumber);
    } catch (error) {
      console.error('Error activating AI fallback:', error);
    }

    // Record fallback event
    try {
      this.gameStateManager?.recordPartnerFallback?.({
        reason: 'partner-disconnected',
        stage: 'experiment-transition',
        at: Date.now(),
        fallbackAIType: fallbackType
      });
      this.timelineManager?.recordKidMatchFallback?.('partner-disconnected', fallbackType);
    } catch (error) {
      console.error('Error recording fallback event:', error);
    }

    // Update UI
    try {
      this.uiManager.setPlayerInfo(this.playerIndex, 'human-ai');
    } catch (error) {
      console.error('Error updating UI:', error);
    }

    // Stop inactivity tracking since we're no longer in human-human mode
    this.stopInactivityTracking();

    console.log(`✅ AI fallback activated - Player${aiPlayerNumber} is now ${fallbackType}`);
  }

  startInactivityTracking(experimentType = null) {
    // Check if inactivity fallback is enabled
    const inactivityFallbackEnabled = CONFIG?.multiplayer?.inactivityFallback?.enabled !== false;
    const trackingExperimentType = String(experimentType || this.gameStateManager?.getCurrentState?.()?.experimentType || '');
    const isTwoPlayerGame = trackingExperimentType.includes('2P');

    // Only enable in human-human mode
    const isHumanHuman = CONFIG.game.players.player1.type === 'human' &&
                         CONFIG.game.players.player2.type === 'human';

    console.log('🔍 startInactivityTracking called:');
    console.log('  - isHumanHuman:', isHumanHuman);
    console.log('  - experimentType:', trackingExperimentType);
    console.log('  - isTwoPlayerGame:', isTwoPlayerGame);
    console.log('  - inactivityFallbackEnabled:', inactivityFallbackEnabled);
    console.log('  - timeoutMs:', this._inactivityTracking.inactivityTimeoutMs);
    console.log('  - checkIntervalMs:', this._inactivityTracking.checkIntervalMs);

    if (!isHumanHuman || !isTwoPlayerGame || !inactivityFallbackEnabled) {
      if (!inactivityFallbackEnabled) {
        console.log('⚠️ Partner inactivity fallback is disabled in config');
      }
      if (!isTwoPlayerGame) {
        console.log('⚠️ Not in a 2P game - inactivity fallback will not run for', trackingExperimentType || 'unknown');
      }
      if (!isHumanHuman) {
        console.log('⚠️ Not in human-human mode - P1:', CONFIG.game.players.player1.type, 'P2:', CONFIG.game.players.player2.type);
      }
      this.stopInactivityTracking();
      return;
    }

    const timeoutSeconds = Math.round(this._inactivityTracking.inactivityTimeoutMs / 1000);
    console.log(`🕐 Starting partner inactivity tracking (${timeoutSeconds}s timeout)`);

    // Clear any existing timer BEFORE enabling a new one
    if (this._inactivityTracking.inactivityTimerId) {
      clearInterval(this._inactivityTracking.inactivityTimerId);
      this._inactivityTracking.inactivityTimerId = null;
    }

    // Now enable and initialize tracking
    this._inactivityTracking.enabled = true;
    this._inactivityTracking.partnerLastMoveTime = Date.now(); // Initialize with current time
    this._inactivityTracking.experimentType = trackingExperimentType;

    // Set up periodic check for partner inactivity
    this._inactivityTracking.inactivityTimerId = setInterval(() => {
      this.checkPartnerInactivity();
    }, this._inactivityTracking.checkIntervalMs);

    console.log('✅ Inactivity tracking timer started with ID:', this._inactivityTracking.inactivityTimerId);
  }

  stopInactivityTracking() {
    if (this._inactivityTracking.inactivityTimerId) {
      clearInterval(this._inactivityTracking.inactivityTimerId);
      this._inactivityTracking.inactivityTimerId = null;
    }
    this._inactivityTracking.enabled = false;
    this._inactivityTracking.experimentType = null;
    console.log('⏹️ Partner inactivity tracking stopped');
  }

  updatePartnerLastMoveTime() {
    if (this._inactivityTracking.enabled) {
      this._inactivityTracking.partnerLastMoveTime = Date.now();
      console.log('📝 Partner moved - resetting inactivity timer');
    }
  }

  checkPartnerInactivity() {
    console.log('🔍 checkPartnerInactivity called - enabled:', this._inactivityTracking.enabled, 'lastMoveTime:', this._inactivityTracking.partnerLastMoveTime);

    if (!this._inactivityTracking.enabled || !this._inactivityTracking.partnerLastMoveTime) {
      console.log('⚠️ Inactivity check skipped - not enabled or no last move time');
      return;
    }

    if (!this.shouldApplyPartnerFallbackNow()) {
      console.log('Inactivity tracking stopped outside an active human-human trial');
      this.stopInactivityTracking();
      return;
    }

    const timeSinceLastMove = Date.now() - this._inactivityTracking.partnerLastMoveTime;

    console.log(`⏱️ Time since last partner move: ${Math.round(timeSinceLastMove / 1000)}s (timeout: ${Math.round(this._inactivityTracking.inactivityTimeoutMs / 1000)}s)`);

    if (timeSinceLastMove >= this._inactivityTracking.inactivityTimeoutMs) {
      console.log(`⏰ Partner inactive for ${Math.round(timeSinceLastMove / 1000)}s - activating AI fallback`);

      // Stop tracking to prevent multiple triggers
      this.stopInactivityTracking();

      // Activate AI fallback due to inactivity
      this.activateAIFallbackDueToInactivity();
    } else {
      // Log remaining time for debugging
      const remainingTime = this._inactivityTracking.inactivityTimeoutMs - timeSinceLastMove;
      console.log(`⏱️ Partner inactive for ${Math.round(timeSinceLastMove / 1000)}s, ${Math.round(remainingTime / 1000)}s remaining`);
    }
  }

  activateAIFallbackDueToInactivity() {
    if (!this.shouldApplyPartnerFallbackNow()) return;
    console.log('🤖 Activating AI fallback due to partner inactivity');

    const fallbackType = (CONFIG?.multiplayer?.fallbackAIType) || 'rl_joint';

    // Determine which player index should be AI (opposite of local player)
    const aiPlayerNumber = (this.playerIndex === 0) ? 2 : 1;

    // Update config to use AI fallback
    GameConfigUtils.setPlayerType(aiPlayerNumber, fallbackType);

    // Update timeline mode if using timeline
    if (this.timelineManager) {
      this.timelineManager.gameMode = 'human-ai';
    }

    // Activate AI fallback in experiment manager
    try {
      this.experimentManager?.activateAIFallback?.(fallbackType, aiPlayerNumber);
    } catch (error) {
      console.error('Error activating AI fallback:', error);
    }

    // Record fallback event
    try {
      this.gameStateManager?.recordPartnerFallback?.({
        reason: 'partner-inactivity',
        stage: 'in-game',
        at: Date.now(),
        fallbackAIType: fallbackType
      });
      this.timelineManager?.recordKidMatchFallback?.('partner-inactivity', fallbackType);
    } catch (error) {
      console.error('Error recording fallback event:', error);
    }

    // Show user notification
    try {
      this.uiManager.showGameStatus('🤖 Partner inactive - switching to AI partner', 'info');
      setTimeout(() => {
        this.uiManager.showGameStatus('');
      }, 3000);
    } catch (error) {
      console.error('Error updating UI:', error);
    }

    console.log(`✅ AI fallback activated due to inactivity - Player${aiPlayerNumber} is now ${fallbackType}`);
  }

  handleTrialStart(experimentType, experimentIndex, trialIndex) {
    console.log(`🎬 Trial start notification received: ${experimentType} (${experimentIndex}, ${trialIndex})`);
    console.log('🔍 Player types - P1:', CONFIG.game.players.player1.type, 'P2:', CONFIG.game.players.player2.type);

    // Start inactivity tracking for human-human trials
    const isHumanHuman = CONFIG.game.players.player1.type === 'human' &&
                         CONFIG.game.players.player2.type === 'human';

    console.log('🔍 Is human-human:', isHumanHuman, 'Experiment type:', experimentType);

    if (isHumanHuman && experimentType && experimentType.includes('2P')) {
      console.log('🕐 Starting inactivity tracking for human-human trial');
      this.startInactivityTracking(experimentType);
    } else {
      console.log('⚠️ Not starting inactivity tracking - isHumanHuman:', isHumanHuman, 'is2P:', experimentType?.includes('2P'));
      this.stopInactivityTracking();
    }

    // Reset trial completion guard at the start of each trial
    this._trialCompleteHandled = false;

    this.recordDataCheckpoint('trial_started', {
      experimentType,
      experimentIndex,
      trialIndex,
      player1Type: CONFIG?.game?.players?.player1?.type || null,
      player2Type: CONFIG?.game?.players?.player2?.type || null
    });
  }

  handleTrialEnd() {
    console.log('🔚 Trial end notification received - stopping inactivity tracking');
    this.stopInactivityTracking();
    this._hhSync.pendingMoves = { 0: null, 1: null };
    this.clearKidWaitingForTeammateResponse();
  }

  // Cleanup
  destroy() {
    // Stop real-time synchronization
    this.stopRealTimeSync();

    // Stop inactivity tracking
    this.stopInactivityTracking();

    if (this.networkManager) {
      this.networkManager.disconnect();
    }

    if (this.uiManager) {
      this.uiManager.destroy();
    }

    this.isInitialized = false;
  }
}
