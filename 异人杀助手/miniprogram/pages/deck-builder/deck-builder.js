// pages/deck-builder/deck-builder.js - 卡组编辑器
const cardsData = require('../../data/cards.js')
const { getDeck, saveDeck } = require('../../utils/storage.js')
const {
  getTierColor,
  getTierName,
  getCategoryColor,
  getCategoryIcon,
  truncate,
  highlightEffect
} = require('../../utils/format.js')

// ========== 卡组规则常量 ==========
const MAIN_MAX = 30        // 主卡组上限
const RIVER_MAX = 5        // 牌河上限
const TOTAL_MAX = MAIN_MAX + RIVER_MAX
const SAME_NAME_MAX = 2    // 同名卡最多 2 张
const LEGEND_MAX = 1       // 传说卡（卡名含"·"）至多 1 张

// 一级分类 -> 样式 key 映射
const CAT_KEY_MAP = { '法术': 'spell', '装备': 'equip', '状态': 'status' }

// 构建卡牌 id -> 卡牌对象 的查找表（模块级缓存）
const cardMap = {}
cardsData.forEach(function (c) { cardMap[c.id] = c })

Page({
  data: {
    deckId: '',
    deck: null,             // 当前卡组对象 {id,name,mainDeck,river,createdAt,updatedAt}
    notFound: false,        // 是否未找到卡组
    mainGroups: [],         // 主卡组按卡名分组后的展示列表
    riverGroups: [],        // 牌河按卡名分组后的展示列表
    stats: {                // 统计信息
      mainCount: 0,
      riverCount: 0,
      totalCount: 0,
      mainValid: false,
      riverValid: false,
      totalValid: false,
      legendCount: 0,
      isComplete: false
    },
    violations: [],         // 规则违规列表 [{type,text}]
    hasViolation: false,
    mainCollapsed: false    // 主卡组是否折叠
  },

  // 首次 onShow 标记（避免与 onLoad 重复加载）
  _firstShow: true,

  // ========== 生命周期 ==========
  onLoad(options) {
    this._firstShow = true
    const id = options.id || ''
    this.setData({ deckId: id })
    if (!id) {
      this.setData({ notFound: true })
      return
    }
    this.loadDeck()
  },

  onShow() {
    // 首次进入由 onLoad 处理，跳过本次
    if (this._firstShow) {
      this._firstShow = false
      return
    }
    // 从卡牌图鉴选卡返回后，重新从 storage 读取最新卡组数据
    if (this.data.deckId && !this.data.notFound) {
      this.loadDeck()
    }
  },

  // ========== 加载卡组 ==========
  loadDeck() {
    const id = this.data.deckId
    const raw = getDeck(id)
    if (!raw) {
      this.setData({ notFound: true, deck: null })
      return
    }
    // 规范化字段，防御历史脏数据
    const deck = {
      id: raw.id,
      name: raw.name || '未命名卡组',
      mainDeck: Array.isArray(raw.mainDeck) ? raw.mainDeck : [],
      river: Array.isArray(raw.river) ? raw.river : [],
      createdAt: raw.createdAt || Date.now(),
      updatedAt: raw.updatedAt || Date.now()
    }
    this.setData({ notFound: false, deck: deck })
    this.buildDisplay()
    wx.setNavigationBarTitle({ title: deck.name })
  },

  // ========== 构建展示数据（分组 + 统计 + 校验） ==========
  buildDisplay() {
    const deck = this.data.deck
    if (!deck) return

    const main = deck.mainDeck
    const river = deck.river

    // 合并统计同名卡数量（主卡组 + 牌河）
    const nameCount = {}
    main.concat(river).forEach(function (id) {
      const c = cardMap[id]
      if (c) nameCount[c.name] = (nameCount[c.name] || 0) + 1
    })

    // 统计传说卡实例数
    let legendCount = 0
    main.concat(river).forEach(function (id) {
      const c = cardMap[id]
      if (c && c.name.indexOf('·') > -1) legendCount++
    })

    const mainGroups = this.groupCards(main, nameCount)
    const riverGroups = this.groupCards(river, nameCount)
    const violations = this.computeViolations(main, river, nameCount)

    const mainCount = main.length
    const riverCount = river.length
    const totalCount = mainCount + riverCount
    const mainValid = mainCount === MAIN_MAX
    const riverValid = riverCount === RIVER_MAX
    const totalValid = totalCount === TOTAL_MAX
    const isComplete = mainValid && riverValid && violations.length === 0

    this.setData({
      mainGroups: mainGroups,
      riverGroups: riverGroups,
      violations: violations,
      hasViolation: violations.length > 0,
      stats: {
        mainCount: mainCount,
        riverCount: riverCount,
        totalCount: totalCount,
        mainValid: mainValid,
        riverValid: riverValid,
        totalValid: totalValid,
        legendCount: legendCount,
        isComplete: isComplete
      }
    })
  },

  // 将卡牌 id 数组按卡牌（同名）分组，富化展示字段
  groupCards(cardIds, nameCount) {
    const countMap = {}
    cardIds.forEach(function (id) {
      countMap[id] = (countMap[id] || 0) + 1
    })

    const list = Object.keys(countMap).map(function (id) {
      const c = cardMap[id]
      if (!c) return null
      const isLegend = c.name.indexOf('·') > -1
      const nameTotal = nameCount[c.name] || 0
      const limit = isLegend ? LEGEND_MAX : SAME_NAME_MAX
      return {
        id: id,
        name: c.name,
        count: countMap[id],
        value: c.value || '',
        category: c.category,
        catKey: CAT_KEY_MAP[c.category] || 'spell',
        catIcon: getCategoryIcon(c.category),
        catColor: getCategoryColor(c.category),
        subCategory: c.subCategory || '',
        tier: c.tier,
        tierNum: c.tierNum,
        tierColor: getTierColor(c.tierNum),
        tierName: getTierName(c.tierNum),
        isLegend: isLegend,
        nameTotal: nameTotal,
        overLimit: nameTotal > limit,
        effectShort: truncate(c.effect, 120),
        effectSegments: highlightEffect(truncate(c.effect, 120))
      }
    }).filter(Boolean)

    // 排序：等阶高的在前，再按卡名
    list.sort(function (a, b) {
      if (a.tierNum !== b.tierNum) return b.tierNum - a.tierNum
      return a.name.localeCompare(b.name)
    })
    return list
  },

  // 实时规则校验
  computeViolations(main, river, nameCount) {
    const violations = []
    const mainCount = main.length
    const riverCount = river.length

    if (mainCount !== MAIN_MAX) {
      violations.push({
        type: 'main',
        text: '主卡组需 ' + MAIN_MAX + ' 张，当前 ' + mainCount + ' 张'
      })
    }
    if (riverCount !== RIVER_MAX) {
      violations.push({
        type: 'river',
        text: '牌河需 ' + RIVER_MAX + ' 张，当前 ' + riverCount + ' 张'
      })
    }

    // 同名卡 / 传说卡数量校验（按卡名合并主卡组与牌河）
    Object.keys(nameCount).forEach(function (name) {
      const cnt = nameCount[name]
      const isLegend = name.indexOf('·') > -1
      if (isLegend) {
        if (cnt > LEGEND_MAX) {
          violations.push({
            type: 'legend',
            text: '传说卡「' + name + '」至多 ' + LEGEND_MAX + ' 张（当前 ' + cnt + ' 张）'
          })
        }
      } else {
        if (cnt > SAME_NAME_MAX) {
          violations.push({
            type: 'name',
            text: '「' + name + '」同名卡超过 ' + SAME_NAME_MAX + ' 张上限（' + cnt + ' 张）'
          })
        }
      }
    })

    return violations
  },

  // ========== 提交变更（更新内存 + 持久化 + 重建展示） ==========
  // 说明：因卡牌图鉴页也会读写同一卡组，这里每次变更都即时落盘，
  // 保证以 storage 为唯一数据源，跨页返回后 onShow 重读不会丢失编辑。
  commit(deck) {
    deck.updatedAt = Date.now()
    this.setData({ deck: deck })
    saveDeck(deck)
    this.buildDisplay()
  },

  // ========== 编辑卡组名称 ==========
  editName() {
    const old = this.data.deck
    if (!old) return
    wx.showModal({
      title: '编辑卡组名称',
      editable: true,
      content: old.name,
      placeholderText: '请输入卡组名称',
      success: (res) => {
        if (!res.confirm) return
        const name = (res.content || '').trim()
        if (!name) {
          wx.showToast({ title: '名称不能为空', icon: 'none' })
          return
        }
        const deck = {
          id: old.id,
          name: name,
          mainDeck: old.mainDeck.slice(),
          river: old.river.slice(),
          createdAt: old.createdAt,
          updatedAt: 0
        }
        this.commit(deck)
        wx.setNavigationBarTitle({ title: name })
      }
    })
  },

  // ========== 添加卡牌（跳转卡牌图鉴） ==========
  addCard() {
    if (!this.data.deckId) return
    wx.navigateTo({
      url: '/pages/card-pedia/card-pedia?mode=deckbuild&deckId=' + this.data.deckId
    })
  },

  // ========== 保存 ==========
  onSave() {
    const deck = this.data.deck
    if (!deck) return
    saveDeck(deck)
    if (this.data.hasViolation) {
      wx.showToast({ title: '已保存（仍有规则违规）', icon: 'none', duration: 1500 })
    } else if (this.data.stats.isComplete) {
      wx.showToast({ title: '保存成功，卡组已合规', icon: 'success', duration: 1500 })
    } else {
      wx.showToast({ title: '已保存', icon: 'success', duration: 1200 })
    }
  },

  // ========== 另存为新卡组 ==========
  onSaveAs() {
    const old = this.data.deck
    if (!old) return
    wx.showModal({
      title: '另存为新卡组',
      editable: true,
      content: old.name + '（副本）',
      placeholderText: '请输入新卡组名称',
      success: (res) => {
        if (!res.confirm) return
        const name = (res.content || '').trim()
        if (!name) {
          wx.showToast({ title: '名称不能为空', icon: 'none' })
          return
        }
        const now = Date.now()
        const newId = 'deck_' + now
        const newDeck = {
          id: newId,
          name: name,
          mainDeck: old.mainDeck.slice(),
          river: old.river.slice(),
          createdAt: now,
          updatedAt: now
        }
        saveDeck(newDeck)
        wx.showToast({ title: '已另存为新卡组', icon: 'success', duration: 1500 })
        // 跳转到新卡组的编辑页
        setTimeout(() => {
          wx.redirectTo({
            url: '/pages/deck-builder/deck-builder?id=' + newId
          })
        }, 1000)
      }
    })
  },

  // ========== 清空卡组 ==========
  clearDeck() {
    const old = this.data.deck
    if (!old) return
    wx.showModal({
      title: '清空卡组',
      content: '确定要清空所有卡牌吗？此操作不可恢复。',
      confirmText: '清空',
      confirmColor: '#c0392b',
      success: (res) => {
        if (!res.confirm) return
        const deck = {
          id: old.id,
          name: old.name,
          mainDeck: [],
          river: [],
          createdAt: old.createdAt,
          updatedAt: 0
        }
        this.commit(deck)
        wx.showToast({ title: '已清空', icon: 'none', duration: 1000 })
      }
    })
  },

  // ========== 删除单张卡牌 ==========
  removeCard(e) {
    const { zone, id } = e.currentTarget.dataset
    this.deleteOne(zone, id)
  },

  deleteOne(zone, id) {
    const old = this.data.deck
    if (!old) return
    const src = zone === 'main' ? old.mainDeck : old.river
    const idx = src.indexOf(id)
    if (idx === -1) return
    const newArr = src.slice()
    newArr.splice(idx, 1)   // 精确删除一张
    const deck = {
      id: old.id,
      name: old.name,
      mainDeck: zone === 'main' ? newArr : old.mainDeck.slice(),
      river: zone === 'river' ? newArr : old.river.slice(),
      createdAt: old.createdAt,
      updatedAt: 0
    }
    this.commit(deck)
    wx.showToast({ title: '已删除', icon: 'none', duration: 800 })
  },

  // ========== 卡牌在主卡组与牌河之间移动 ==========
  moveCard(e) {
    const { from, id } = e.currentTarget.dataset
    this.moveOne(from, id)
  },

  moveOne(from, id) {
    const old = this.data.deck
    if (!old) return
    const fromArr = from === 'main' ? old.mainDeck : old.river
    const toArr = from === 'main' ? old.river : old.mainDeck
    const idx = fromArr.indexOf(id)
    if (idx === -1) return
    const newFrom = fromArr.slice()
    newFrom.splice(idx, 1)
    const newTo = toArr.slice()
    newTo.push(id)
    const deck = {
      id: old.id,
      name: old.name,
      mainDeck: from === 'main' ? newFrom : newTo,
      river: from === 'main' ? newTo : newFrom,
      createdAt: old.createdAt,
      updatedAt: 0
    }
    this.commit(deck)
    wx.showToast({
      title: from === 'main' ? '已移至牌河' : '已移至主卡组',
      icon: 'none',
      duration: 800
    })
  },

  // ========== 卡牌行点击 / 长按 -> 操作菜单 ==========
  onCardAction(e) {
    const { zone, id } = e.currentTarget.dataset
    const card = cardMap[id]
    if (!card) return
    const moveLabel = zone === 'main' ? '移动到牌河' : '移动到主卡组'
    wx.showActionSheet({
      itemList: ['查看详情', '删除一张', moveLabel],
      itemColor: '#2a2520',
      success: (res) => {
        if (res.tapIndex === 0) {
          wx.navigateTo({ url: '/pages/card-detail/card-detail?id=' + id })
        } else if (res.tapIndex === 1) {
          this.deleteOne(zone, id)
        } else if (res.tapIndex === 2) {
          this.moveOne(zone, id)
        }
      }
    })
  },

  // ========== 折叠 / 展开主卡组 ==========
  toggleMain() {
    this.setData({ mainCollapsed: !this.data.mainCollapsed })
  },

  // ========== 返回 ==========
  goBack() {
    wx.navigateBack()
  }
})
