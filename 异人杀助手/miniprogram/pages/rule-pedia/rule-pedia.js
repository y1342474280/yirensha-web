// pages/rule-pedia/rule-pedia.js - 规则图鉴页
const { searchFilter } = require('../../utils/format.js')

Page({
  data: {
    // 0 = 核心规则, 1 = 词条词典
    activeTab: 0,
    // 规则列表（带展开状态与测量高度）
    rules: [],
    // 词条原始数据
    terms: [],
    // 按分类分组后的词条
    termGroups: [],
    // 搜索关键字
    keyword: '',
    // 统计
    ruleCount: 0,
    termCount: 0
  },

  onLoad() {
    this.loadRules()
    this.loadTerms()
  },

  // ========== 数据加载 ==========
  loadRules() {
    const rules = require('../../data/rules.js')
    // 找到第一个有内容的章节作为默认展开项
    let firstContentIdx = rules.findIndex(r => r.content && r.content.length > 0)
    if (firstContentIdx === -1) firstContentIdx = 0

    const rulesWithState = rules.map((r, i) => ({
      ...r,
      index: i,
      expanded: i === firstContentIdx,
      wrapHeight: 0 // 动态测量后的内容高度(px)，0 表示未测量
    }))

    this.setData({
      rules: rulesWithState,
      ruleCount: rules.length
    }, () => {
      // 渲染后测量默认展开项的真实高度，保证后续收起/展开动画精确
      // （未测量前由 WXML 中的 2000px 兜底值保证内容完整显示，无闪烁）
      this.measureSection(firstContentIdx, h => {
        if (h > 0) {
          this.setData({ [`rules[${firstContentIdx}].wrapHeight`]: h })
        }
      })
    })
  },

  loadTerms() {
    const terms = require('../../data/terms.js')
    this.setData({
      terms,
      termCount: terms.length,
      termGroups: this.groupTerms(terms, '')
    })
  },

  // 按分类分组词条（同时支持关键字过滤）
  groupTerms(terms, keyword) {
    let list = terms
    if (keyword && keyword.trim()) {
      list = searchFilter(terms, keyword, ['name', 'description', 'category'])
    }
    const map = {}
    const order = []
    list.forEach((t, i) => {
      if (!map[t.category]) {
        map[t.category] = []
        order.push(t.category)
      }
      // 附加唯一标识，避免同名词条(wx:key)冲突
      map[t.category].push({ ...t, uid: `${t.category}__${t.name}__${i}` })
    })
    return order.map(category => ({
      category,
      items: map[category]
    }))
  },

  // ========== Tab 切换 ==========
  switchTab(e) {
    const tab = Number(e.currentTarget.dataset.tab)
    if (tab === this.data.activeTab) return
    this.setData({ activeTab: tab })
  },

  // ========== 折叠面板 ==========
  toggleSection(e) {
    const idx = e.currentTarget.dataset.index
    const rules = this.data.rules
    const rule = rules[idx]
    if (!rule) return

    if (rule.expanded) {
      // 收起：直接将高度归零，触发收起动画
      rules[idx].expanded = false
      rules[idx].wrapHeight = 0
      this.setData({ rules })
    } else {
      // 展开：先测量子节点自然高度，再一次性赋值 expanded 与高度，
      // 保证动画从 0 平滑过渡到真实高度（避免多次 setData 造成跳变）
      this.measureSection(idx, h => {
        rules[idx].expanded = true
        rules[idx].wrapHeight = h
        this.setData({ rules })
      })
    }
  },

  // 测量某个章节内容的真实高度（子节点始终在 DOM 中，折叠时亦可测量）
  // 仅回传高度，不在此处 setData，交由调用方统一更新
  measureSection(idx, callback) {
    const query = this.createSelectorQuery().in(this)
    query.select(`#rule-content-${idx}`).boundingClientRect()
    query.exec(res => {
      const h = res && res[0] ? res[0].height : 0
      if (typeof callback === 'function') callback(h)
    })
  },

  // ========== 词条搜索 ==========
  onSearch(e) {
    const keyword = e.detail.value
    this.setData({
      keyword,
      termGroups: this.groupTerms(this.data.terms, keyword)
    })
  },

  clearSearch() {
    this.setData({
      keyword: '',
      termGroups: this.groupTerms(this.data.terms, '')
    })
  }
})
