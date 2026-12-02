// pages/referee/referee.js - 裁判模式
const { saveRefereeState, getRefereeState, clearRefereeState } = require('../../utils/storage.js')

// 等阶配置
const TIER_CONFIG = [
  { field: 'spellTier', label: '法术', icon: '✦', color: '#5a4a75' },
  { field: 'equipTier', label: '装备', icon: '⚔', color: '#a88a4a' },
  { field: 'statusTier', label: '状态', icon: '◈', color: '#356a7a' }
]

// 属性组（不含等阶系统，等阶已移至头部固定显示+专用控制面板）
const STAT_GROUPS = [
  {
    groupName: '生命资源',
    stats: [
      { field: 'hp', label: '生命值' },
      { field: 'armor', label: '护甲值' },
      { field: 'armorDuration', label: '护甲持续' }
    ]
  },
  {
    groupName: '灵能资源',
    stats: [
      { field: 'psy', label: '灵能' },
      { field: 'psyMax', label: '灵能上限' }
    ]
  },
  {
    groupName: '战斗属性',
    stats: [
      { field: 'attack', label: '攻击力' },
      { field: 'chain', label: '连锁数' },
      { field: 'diceCount', label: '掷骰次数' }
    ]
  }
]

// 创建默认玩家
function createDefaultPlayer(name) {
  return {
    name: name,
    hp: 40,
    armor: 0,
    armorDuration: 0,
    psy: 2,
    psyMax: 2,
    attack: 3,
    spellTier: 1,
    equipTier: 1,
    statusTier: 1,
    chain: 0,
    handCards: 0,
    equipCount: 0,
    statusCount: 0,
    diceCount: 0,
    tempStatuses: [],
    // 临时等阶变化（数组，每条 {delta: ±1, rounds: N}，按回合数自动过期）
    tempTierChanges: { spellTier: [], equipTier: [], statusTier: [] },
    // 本回合是否升过阶（用于回合结束检查）
    tierUpgradedThisTurn: false,
    // 第三轮额外升阶是否已使用（仅玩家二在第三轮有效）
    extraUpgradeRound3: false
  }
}

// 创建默认状态
function createDefaultState() {
  var p1 = createDefaultPlayer('玩家一')
  var p2 = createDefaultPlayer('玩家二')
  return {
    currentPlayer: 0,
    round: 1,
    actedThisRound: [false, false],
    // 回合开始时对方的生命值（用于检测是否进行了攻击）
    turnStartOpponentHp: p2.hp,
    players: [p1, p2]
  }
}

Page({
  data: {
    state: null,
    playerDisplays: [],
    expandedPlayer: 0,
    // 临时状态添加弹窗
    showAddStatus: false,
    addStatusPlayerIdx: 0,
    newStatusName: '',
    newStatusRounds: 1,
    // 临时等阶改变弹窗
    showTempTier: false,
    tempTierPlayerIdx: 0,
    tempTierField: '',
    tempTierLabel: '',
    tempTierDirection: 1,
    tempTierRounds: 1,
    // 是否平板布局
    isTablet: false
  },

  onLoad: function () {
    var sysInfo = wx.getSystemInfoSync()
    this.setData({ isTablet: sysInfo.windowWidth >= 600 })

    var state = getRefereeState()
    if (!state || !state.players || state.players.length < 2) {
      state = createDefaultState()
    } else {
      // 向后兼容：补充新字段
      state.players.forEach(function (p) {
        if (!p.tempTierChanges) {
          p.tempTierChanges = { spellTier: [], equipTier: [], statusTier: [] }
        } else {
          // 向后兼容：旧版 tempTierChanges 是数字，转换为数组
          ['spellTier', 'equipTier', 'statusTier'].forEach(function (field) {
            var oldVal = p.tempTierChanges[field]
            if (typeof oldVal === 'number') {
              p.tempTierChanges[field] = oldVal !== 0 ? [{ delta: oldVal, rounds: 1 }] : []
            } else if (!Array.isArray(oldVal)) {
              p.tempTierChanges[field] = []
            }
          })
        }
        if (p.tierUpgradedThisTurn === undefined) {
          p.tierUpgradedThisTurn = false
        }
        if (p.diceCount === undefined) {
          p.diceCount = 0
        }
        if (p.extraUpgradeRound3 === undefined) {
          p.extraUpgradeRound3 = false
        }
      })
      if (state.turnStartOpponentHp === undefined) {
        state.turnStartOpponentHp = state.players[1 - state.currentPlayer].hp
      }
    }

    this.setData({
      state: state,
      expandedPlayer: state.currentPlayer
    })
    this.refreshDisplay()
  },

  // 构建显示数据
  refreshDisplay: function () {
    var state = this.data.state
    var self = this
    var playerDisplays = state.players.map(function (player, idx) {
      // 构建等阶显示数据（头部固定显示）
      var tiers = TIER_CONFIG.map(function (t) {
        var baseVal = player[t.field]
        var tempArr = (player.tempTierChanges && Array.isArray(player.tempTierChanges[t.field])) ? player.tempTierChanges[t.field] : []
        // 计算临时变化总和
        var tempVal = 0
        tempArr.forEach(function (tc) { tempVal += tc.delta })
        var displayVal = baseVal + tempVal
        var tempDisplay = ''
        var tempClass = ''
        if (tempVal > 0) {
          tempDisplay = '+' + tempVal
          tempClass = 'temp-up'
        } else if (tempVal < 0) {
          tempDisplay = '' + tempVal
          tempClass = 'temp-down'
        }
        // 构建临时变化列表
        var tempList = tempArr.map(function (tc, i) {
          return {
            idx: i,
            delta: tc.delta,
            rounds: tc.rounds,
            display: (tc.delta > 0 ? '+' : '') + tc.delta,
            isUp: tc.delta > 0
          }
        })
        return {
          field: t.field,
          label: t.label,
          icon: t.icon,
          color: t.color,
          baseValue: baseVal,
          tempValue: tempVal,
          tempCount: tempArr.length,
          displayValue: displayVal,
          tempDisplay: tempDisplay,
          tempClass: tempClass,
          tempList: tempList
        }
      })

      // 构建属性组（不含等阶）
      var groups = STAT_GROUPS.map(function (group) {
        return {
          groupName: group.groupName,
          stats: group.stats.map(function (stat) {
            return {
              field: stat.field,
              label: stat.label,
              value: player[stat.field]
            }
          })
        }
      })

      return {
        idx: idx,
        name: player.name,
        isActive: idx === state.currentPlayer,
        isExpanded: idx === self.data.expandedPlayer,
        hp: player.hp,
        armor: player.armor,
        psy: player.psy,
        psyMax: player.psyMax,
        attack: player.attack,
        diceCount: player.diceCount || 0,
        extraUpgradeRound3: player.extraUpgradeRound3 || false,
        round: state.round,
        tiers: tiers,
        groups: groups,
        tempStatuses: player.tempStatuses || []
      }
    })
    this.setData({ playerDisplays: playerDisplays })
  },

  persist: function () {
    saveRefereeState(this.data.state)
  },

  // ========== 普通属性调整 ==========
  adjustStat: function (e) {
    var dataset = e.currentTarget.dataset
    var playerIdx = dataset.playerIdx
    var field = dataset.field
    var delta = parseInt(dataset.delta)
    var state = this.data.state
    var player = state.players[playerIdx]
    player[field] = this.clampValue(field, player[field] + delta, player)
    this.setData({ state: state })
    this.refreshDisplay()
    this.persist()
    wx.vibrateShort({ type: 'light' })
  },

  adjustStatLarge: function (e) {
    var dataset = e.currentTarget.dataset
    var playerIdx = dataset.playerIdx
    var field = dataset.field
    var delta = parseInt(dataset.delta) * 5
    var state = this.data.state
    var player = state.players[playerIdx]
    player[field] = this.clampValue(field, player[field] + delta, player)
    this.setData({ state: state })
    this.refreshDisplay()
    this.persist()
    wx.vibrateShort({ type: 'medium' })
  },

  editStat: function (e) {
    var dataset = e.currentTarget.dataset
    var playerIdx = dataset.playerIdx
    var field = dataset.field
    var player = this.data.state.players[playerIdx]
    var currentValue = player[field]
    var self = this

    wx.showModal({
      title: '修改数值',
      editable: true,
      placeholderText: '输入新数值',
      content: String(currentValue),
      success: function (res) {
        if (res.confirm) {
          var newVal = parseInt(res.content)
          if (isNaN(newVal)) {
            wx.showToast({ title: '请输入数字', icon: 'none' })
            return
          }
          newVal = self.clampValue(field, newVal, player)
          var state = self.data.state
          state.players[playerIdx][field] = newVal
          self.setData({ state: state })
          self.refreshDisplay()
          self.persist()
        }
      }
    })
  },

  clampValue: function (field, val, player) {
    if (field === 'spellTier' || field === 'equipTier' || field === 'statusTier') {
      return Math.max(0, Math.min(3, val))
    } else if (field === 'psy') {
      return Math.max(0, Math.min(player.psyMax, val))
    } else if (field === 'psyMax') {
      return Math.max(1, Math.min(10, val))
    } else if (field === 'hp') {
      return Math.max(0, Math.min(99, val))
    } else {
      return Math.max(0, Math.min(99, val))
    }
  },

  // ========== 等阶控制 ==========
  // 永久升阶 +1
  upgradeTier: function (e) {
    var dataset = e.currentTarget.dataset
    var playerIdx = dataset.playerIdx
    var field = dataset.field
    var state = this.data.state
    var player = state.players[playerIdx]
    var newVal = Math.max(0, Math.min(3, player[field] + 1))
    if (newVal === player[field]) {
      wx.showToast({ title: '已达最高阶', icon: 'none' })
      return
    }
    player[field] = newVal
    player.tierUpgradedThisTurn = true
    this.setData({ state: state })
    this.refreshDisplay()
    this.persist()
    wx.vibrateShort({ type: 'light' })
  },

  // 永久降阶 -1（用于纠正操作）
  downgradeTier: function (e) {
    var dataset = e.currentTarget.dataset
    var playerIdx = dataset.playerIdx
    var field = dataset.field
    var state = this.data.state
    var player = state.players[playerIdx]
    var newVal = Math.max(0, Math.min(3, player[field] - 1))
    if (newVal === player[field]) {
      wx.showToast({ title: '已达最低阶', icon: 'none' })
      return
    }
    player[field] = newVal
    this.setData({ state: state })
    this.refreshDisplay()
    this.persist()
    wx.vibrateShort({ type: 'light' })
  },

  // 显示临时等阶改变弹窗
  showTempTierDialog: function (e) {
    var dataset = e.currentTarget.dataset
    var field = dataset.field
    var label = ''
    TIER_CONFIG.forEach(function (t) {
      if (t.field === field) label = t.label
    })
    this.setData({
      showTempTier: true,
      tempTierPlayerIdx: dataset.playerIdx,
      tempTierField: field,
      tempTierLabel: label,
      tempTierDirection: 1,
      tempTierRounds: 1
    })
  },

  hideTempTierDialog: function () {
    this.setData({ showTempTier: false })
  },

  setTempTierDirection: function (e) {
    var val = parseInt(e.currentTarget.dataset.val) || 1
    this.setData({ tempTierDirection: val })
  },

  setTempTierRounds: function (e) {
    var val = parseInt(e.currentTarget.dataset.val) || 1
    this.setData({ tempTierRounds: val })
  },

  onTempTierRoundsInput: function (e) {
    var val = parseInt(e.detail.value) || 1
    val = Math.max(1, Math.min(99, val))
    this.setData({ tempTierRounds: val })
  },

  // 确认临时等阶改变（添加一条新的临时变化，值固定为±1）
  confirmTempTier: function () {
    var state = this.data.state
    var playerIdx = this.data.tempTierPlayerIdx
    var field = this.data.tempTierField
    var delta = this.data.tempTierDirection
    var rounds = this.data.tempTierRounds
    var player = state.players[playerIdx]
    if (!player.tempTierChanges) {
      player.tempTierChanges = { spellTier: [], equipTier: [], statusTier: [] }
    }
    if (!Array.isArray(player.tempTierChanges[field])) {
      player.tempTierChanges[field] = []
    }
    player.tempTierChanges[field].push({ delta: delta, rounds: rounds })
    this.setData({ state: state, showTempTier: false })
    this.refreshDisplay()
    this.persist()
    wx.vibrateShort({ type: 'light' })
  },

  // 删除单条临时等阶变化
  removeTempTierItem: function (e) {
    var dataset = e.currentTarget.dataset
    var playerIdx = dataset.playerIdx
    var field = dataset.field
    var itemIdx = dataset.itemIdx
    var state = this.data.state
    if (state.players[playerIdx].tempTierChanges && Array.isArray(state.players[playerIdx].tempTierChanges[field])) {
      state.players[playerIdx].tempTierChanges[field].splice(itemIdx, 1)
    }
    this.setData({ state: state })
    this.refreshDisplay()
    this.persist()
    wx.vibrateShort({ type: 'light' })
  },

  // 手动清除某等阶的全部临时变化
  clearTempTier: function (e) {
    var dataset = e.currentTarget.dataset
    var playerIdx = dataset.playerIdx
    var field = dataset.field
    var state = this.data.state
    if (state.players[playerIdx].tempTierChanges && Array.isArray(state.players[playerIdx].tempTierChanges[field])) {
      state.players[playerIdx].tempTierChanges[field] = []
    }
    this.setData({ state: state })
    this.refreshDisplay()
    this.persist()
    wx.vibrateShort({ type: 'light' })
  },

  // ========== 骰子 ==========
  rollDice: function (e) {
    var playerIdx = e.currentTarget.dataset.playerIdx
    var state = this.data.state
    var player = state.players[playerIdx]
    var result = Math.floor(Math.random() * 6) + 1
    player.diceCount = (player.diceCount || 0) + 1
    this.setData({ state: state })
    this.refreshDisplay()
    this.persist()
    wx.vibrateShort({ type: 'medium' })
    wx.showToast({
      title: '🎲 ' + result + ' 点（共' + player.diceCount + '次）',
      icon: 'none',
      duration: 1500
    })
  },

  // ========== 第三轮额外升阶 ==========
  markExtraUpgrade: function () {
    var self = this
    var state = this.data.state
    var playerIdx = state.currentPlayer
    var player = state.players[playerIdx]

    wx.showActionSheet({
      itemList: ['法术阶 +1', '装备阶 +1', '状态阶 +1'],
      success: function (res) {
        var fields = ['spellTier', 'equipTier', 'statusTier']
        var field = fields[res.tapIndex]
        var newVal = Math.max(0, Math.min(3, player[field] + 1))
        if (newVal === player[field]) {
          wx.showToast({ title: '已达最高阶', icon: 'none' })
          return
        }
        player[field] = newVal
        player.extraUpgradeRound3 = true
        player.tierUpgradedThisTurn = true
        self.setData({ state: state })
        self.refreshDisplay()
        self.persist()
        wx.vibrateShort({ type: 'light' })
        wx.showToast({ title: '额外升阶成功', icon: 'success' })
      }
    })
  },

  // ========== 玩家面板展开/收起 ==========
  toggleExpand: function (e) {
    var idx = e.currentTarget.dataset.idx
    this.setData({
      expandedPlayer: this.data.expandedPlayer === idx ? -1 : idx
    })
    this.refreshDisplay()
  },

  // 手动切换当前玩家
  switchPlayer: function (e) {
    var idx = e.currentTarget.dataset.idx
    var state = this.data.state
    state.currentPlayer = idx
    // 切换玩家时重置新玩家的回合状态
    state.players[idx].tierUpgradedThisTurn = false
    // 注意：临时等阶变化按各自持续回合数自动过期，不在此处清除
    // 记录对方生命值
    state.turnStartOpponentHp = state.players[1 - idx].hp
    this.setData({ state: state, expandedPlayer: idx })
    this.refreshDisplay()
    this.persist()
  },

  // ========== 回合结束 ==========
  endTurn: function () {
    var state = this.data.state
    var currentIdx = state.currentPlayer
    var opponentIdx = 1 - currentIdx
    var player = state.players[currentIdx]
    var opponent = state.players[opponentIdx]
    var self = this

    var warnings = []

    // 检查1：对方生命值未变化
    if (opponent.hp === state.turnStartOpponentHp) {
      warnings.push('对方生命值未变化，是否进行了攻击？')
    }

    // 检查2：本回合未升阶
    if (!player.tierUpgradedThisTurn) {
      warnings.push('本回合未升阶，是否需要记录升阶？')
    }

    // 检查3：第三轮玩家二的额外升阶
    if (state.round === 3 && currentIdx === 1 && !player.extraUpgradeRound3) {
      warnings.push('玩家二在第三轮可额外升阶一次，是否已使用？')
    }

    if (warnings.length > 0) {
      wx.showModal({
        title: '回合结束提醒',
        content: warnings.join('\n\n'),
        confirmText: '继续结束',
        cancelText: '返回修改',
        success: function (res) {
          if (res.confirm) {
            self.processTurnEnd(currentIdx)
          }
        }
      })
    } else {
      wx.showModal({
        title: '回合结束',
        content: '确认 ' + player.name + ' 结束回合？',
        success: function (res) {
          if (res.confirm) {
            self.processTurnEnd(currentIdx)
          }
        }
      })
    }
  },

  processTurnEnd: function (currentIdx) {
    var state = this.data.state
    var player = state.players[currentIdx]
    var nextIdx = 1 - currentIdx
    var nextPlayer = state.players[nextIdx]
    var logs = []

    // 1. 临时状态持续回合 -1
    if (player.tempStatuses && player.tempStatuses.length > 0) {
      player.tempStatuses.forEach(function (ts) {
        ts.rounds = ts.rounds - 1
      })
      var before = player.tempStatuses.length
      player.tempStatuses = player.tempStatuses.filter(function (ts) { return ts.rounds > 0 })
      var removed = before - player.tempStatuses.length
      if (removed > 0) {
        logs.push(player.name + ' 的 ' + removed + ' 个临时状态已过期')
      }
    }

    // 2. 护甲持续回合 -1
    if (player.armorDuration > 0) {
      player.armorDuration = player.armorDuration - 1
      if (player.armorDuration === 0) {
        player.armor = 0
        logs.push(player.name + ' 的护甲已失效')
      }
    }

    // 3. 标记已行动
    state.actedThisRound[currentIdx] = true

    // 4. 切换玩家
    state.currentPlayer = nextIdx

    // 5. 恢复下一位玩家的灵能
    nextPlayer.psy = nextPlayer.psyMax
    logs.push(nextPlayer.name + ' 灵能已恢复')

    // 6. 递减当前玩家的临时等阶变化持续回合，移除已过期的
    if (player.tempTierChanges) {
      ['spellTier', 'equipTier', 'statusTier'].forEach(function (field) {
        if (Array.isArray(player.tempTierChanges[field])) {
          var before = player.tempTierChanges[field].length
          player.tempTierChanges[field].forEach(function (tc) {
            tc.rounds = tc.rounds - 1
          })
          player.tempTierChanges[field] = player.tempTierChanges[field].filter(function (tc) {
            return tc.rounds > 0
          })
          var expired = before - player.tempTierChanges[field].length
          if (expired > 0) {
            logs.push(player.name + ' 的 ' + expired + ' 个临时等阶变化已过期')
          }
        }
      })
    }

    // 7. 重置下一位玩家的升阶标记
    nextPlayer.tierUpgradedThisTurn = false

    // 8. 记录对方（当前结束回合的玩家）生命值，供下回合检查
    state.turnStartOpponentHp = player.hp

    // 9. 双方都行动后，轮数 +1
    if (state.actedThisRound[0] && state.actedThisRound[1]) {
      state.round = state.round + 1
      state.actedThisRound = [false, false]
      logs.push('第 ' + state.round + ' 轮开始')
    }

    this.setData({ state: state, expandedPlayer: nextIdx })
    this.refreshDisplay()
    this.persist()

    wx.showToast({
      title: logs.length > 0 ? logs[0] : nextPlayer.name + ' 的回合',
      icon: 'none',
      duration: 2000
    })
    wx.vibrateShort({ type: 'medium' })
  },

  // ========== 临时状态管理 ==========
  showAddStatusDialog: function (e) {
    var playerIdx = e.currentTarget.dataset.playerIdx
    this.setData({
      showAddStatus: true,
      addStatusPlayerIdx: playerIdx,
      newStatusName: '',
      newStatusRounds: 1
    })
  },

  hideAddStatusDialog: function () {
    this.setData({ showAddStatus: false })
  },

  onStatusNameInput: function (e) {
    this.setData({ newStatusName: e.detail.value })
  },

  onStatusRoundsInput: function (e) {
    var val = parseInt(e.detail.value) || 1
    val = Math.max(1, Math.min(99, val))
    this.setData({ newStatusRounds: val })
  },

  setQuickRounds: function (e) {
    var val = parseInt(e.currentTarget.dataset.val) || 1
    this.setData({ newStatusRounds: val })
  },

  confirmAddStatus: function () {
    var name = this.data.newStatusName.trim()
    if (!name) {
      wx.showToast({ title: '请输入状态名称', icon: 'none' })
      return
    }

    var state = this.data.state
    var playerIdx = this.data.addStatusPlayerIdx
    if (!state.players[playerIdx].tempStatuses) {
      state.players[playerIdx].tempStatuses = []
    }
    state.players[playerIdx].tempStatuses.push({
      name: name,
      rounds: this.data.newStatusRounds
    })
    this.setData({ state: state, showAddStatus: false })
    this.refreshDisplay()
    this.persist()
    wx.vibrateShort({ type: 'light' })
  },

  decTempStatus: function (e) {
    var dataset = e.currentTarget.dataset
    var playerIdx = dataset.playerIdx
    var tsIdx = dataset.tsIdx
    var state = this.data.state
    var ts = state.players[playerIdx].tempStatuses[tsIdx]
    ts.rounds = ts.rounds - 1
    if (ts.rounds <= 0) {
      state.players[playerIdx].tempStatuses.splice(tsIdx, 1)
      wx.showToast({ title: '状态已移除', icon: 'none' })
    }
    this.setData({ state: state })
    this.refreshDisplay()
    this.persist()
    wx.vibrateShort({ type: 'light' })
  },

  delTempStatus: function (e) {
    var dataset = e.currentTarget.dataset
    var playerIdx = dataset.playerIdx
    var tsIdx = dataset.tsIdx
    var state = this.data.state
    state.players[playerIdx].tempStatuses.splice(tsIdx, 1)
    this.setData({ state: state })
    this.refreshDisplay()
    this.persist()
    wx.vibrateShort({ type: 'light' })
  },

  // ========== 玩家名称编辑 ==========
  editPlayerName: function (e) {
    var playerIdx = e.currentTarget.dataset.playerIdx
    var player = this.data.state.players[playerIdx]
    var self = this

    wx.showModal({
      title: '修改玩家名称',
      editable: true,
      placeholderText: '输入名称',
      content: player.name,
      success: function (res) {
        if (res.confirm) {
          var name = res.content.trim()
          if (name) {
            var state = self.data.state
            state.players[playerIdx].name = name
            self.setData({ state: state })
            self.refreshDisplay()
            self.persist()
          }
        }
      }
    })
  },

  // ========== 重置 ==========
  resetGame: function () {
    var self = this
    wx.showModal({
      title: '重置对局',
      content: '确认重置所有状态？此操作不可撤销。',
      confirmColor: '#c0392b',
      success: function (res) {
        if (res.confirm) {
          var state = createDefaultState()
          self.setData({ state: state, expandedPlayer: 0 })
          self.refreshDisplay()
          self.persist()
          wx.showToast({ title: '已重置', icon: 'success' })
        }
      }
    })
  },

  clearSave: function () {
    var self = this
    wx.showModal({
      title: '清除存档',
      content: '确认清除裁判模式存档？',
      confirmColor: '#c0392b',
      success: function (res) {
        if (res.confirm) {
          clearRefereeState()
          var state = createDefaultState()
          self.setData({ state: state, expandedPlayer: 0 })
          self.refreshDisplay()
          wx.showToast({ title: '存档已清除', icon: 'success' })
        }
      }
    })
  },

  stopPropagation: function () {},

  onUnload: function () {
    if (this.data.state) {
      this.persist()
    }
  }
})
