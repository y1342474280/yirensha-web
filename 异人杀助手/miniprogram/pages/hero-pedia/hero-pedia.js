// pages/hero-pedia/hero-pedia.js - 英雄图鉴列表页
const { getCollectedHeroes } = require('../../utils/storage.js')
const { searchFilter, getDifficultyStars, getDifficultyLabel } = require('../../utils/format.js')

// 标签展示优先级（与需求列表对齐，其余按数据动态追加）
const TAG_ORDER = ['控制', '爆发', '资源', '快攻', '卖血', '全能', '中期', '反制', '节奏', '装备', '墓地', '续航', '灵活', 'OTK']

// 规范化标签：将 "资源，节奏" 这类逗号拼接拆分为独立标签
function normalizeTags(tags) {
  if (!tags || !Array.isArray(tags)) return []
  const out = []
  tags.forEach(t => {
    if (!t) return
    String(t).split(/[,，]/).forEach(s => {
      const v = s.trim()
      if (v) out.push(v)
    })
  })
  return out
}

Page({
  data: {
    keyword: '',
    allHeroes: [],          // 原始数据（含 _tags/_stars/_diffLabel）
    filtered: [],           // 过滤后用于展示
    difficultyFilter: 0,    // 0=全部, 1-5 对应星数
    tagFilter: '全部',
    difficultyOptions: [],
    tagOptions: [],
    totalCount: 0,
    collectedSet: {}        // { heroId: true }
  },

  onLoad() {
    this.initData()
  },

  onShow() {
    // 从详情页返回后刷新收藏状态
    if (this.data.allHeroes.length) {
      this.refreshCollected()
    }
  },

  initData() {
    const heroes = require('../../data/heroes.js')

    const normalized = heroes.map(h => ({
      ...h,
      _tags: normalizeTags(h.tags),
      _stars: getDifficultyStars(h.difficulty),
      _diffLabel: getDifficultyLabel(h.difficulty)
    }))

    // 难度选项：全部 / 1-5 星
    const difficultyOptions = [
      { value: 0, label: '全部' },
      { value: 1, label: '1星' },
      { value: 2, label: '2星' },
      { value: 3, label: '3星' },
      { value: 4, label: '4星' },
      { value: 5, label: '5星' }
    ]

    // 标签选项：从数据动态收集，按预设优先级排序，未预设的追加在后
    const tagSet = new Set()
    normalized.forEach(h => h._tags.forEach(t => tagSet.add(t)))
    const ordered = []
    TAG_ORDER.forEach(t => {
      if (tagSet.has(t)) {
        ordered.push(t)
        tagSet.delete(t)
      }
    })
    tagSet.forEach(t => ordered.push(t))
    const tagOptions = ['全部'].concat(ordered)

    // 当前收藏集合
    const collectedList = getCollectedHeroes()
    const collectedSet = {}
    collectedList.forEach(id => { collectedSet[id] = true })

    this.setData({
      allHeroes: normalized,
      difficultyOptions,
      tagOptions,
      totalCount: normalized.length,
      collectedSet
    }, () => {
      this.applyFilter()
    })
  },

  // 刷新收藏态（onShow 时调用），同步更新当前列表卡片的收藏角标
  refreshCollected() {
    const collectedList = getCollectedHeroes()
    const collectedSet = {}
    collectedList.forEach(id => { collectedSet[id] = true })
    const filtered = this.data.filtered.map(h =>
      Object.assign({}, h, { _collected: !!collectedSet[h.id] })
    )
    this.setData({ collectedSet, filtered })
  },

  // 执行：难度 + 标签 + 关键词 三级过滤
  applyFilter() {
    const { allHeroes, keyword, difficultyFilter, tagFilter, collectedSet } = this.data
    let list = allHeroes.slice()

    if (difficultyFilter > 0) {
      list = list.filter(h => h.difficulty === difficultyFilter)
    }
    if (tagFilter !== '全部') {
      list = list.filter(h => h._tags.indexOf(tagFilter) > -1)
    }
    list = searchFilter(list, keyword, ['name', 'title'])

    const filtered = list.map(h =>
      Object.assign({}, h, { _collected: !!collectedSet[h.id] })
    )
    this.setData({ filtered })
  },

  onSearch(e) {
    this.setData({ keyword: e.detail.value }, () => this.applyFilter())
  },

  onClearSearch() {
    this.setData({ keyword: '' }, () => this.applyFilter())
  },

  onDifficultyTap(e) {
    const value = Number(e.currentTarget.dataset.value)
    this.setData({ difficultyFilter: value }, () => this.applyFilter())
  },

  onTagTap(e) {
    const tag = e.currentTarget.dataset.tag
    this.setData({ tagFilter: tag }, () => this.applyFilter())
  },

  goDetail(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: '/pages/hero-detail/hero-detail?id=' + id })
  }
})
