// utils/format.js - 数据格式化工具

// ========== 等阶相关 ==========
function getTierNum(tierStr) {
  if (!tierStr) return 0
  if (tierStr.indexOf('一阶') > -1) return 1
  if (tierStr.indexOf('二阶') > -1) return 2
  if (tierStr.indexOf('三阶') > -1) return 3
  return 0
}

function getTierColor(tierNum) {
  var colors = { 1: '#3a7a55', 2: '#a88a4a', 3: '#9a3328' }
  return colors[tierNum] || '#6b6358'
}

function getTierName(tierNum) {
  var names = { 1: '一阶', 2: '二阶', 3: '三阶' }
  return names[tierNum] || '未知'
}

// ========== 分类相关 ==========
function getCategoryColor(category) {
  var colors = {
    '法术': '#5a4a75',
    '装备': '#a88a4a',
    '状态': '#356a7a'
  }
  return colors[category] || '#6b6358'
}

function getCategoryIcon(category) {
  var icons = {
    '法术': '✦',
    '装备': '⚔',
    '状态': '◈'
  }
  return icons[category] || '◆'
}

// ========== 卡牌数值解析 ==========
function parseCardValue(valueStr) {
  if (!valueStr) return { attack: 0, durability: 0, cost: 0, display: '' }
  var result = { attack: 0, durability: 0, cost: 0, display: valueStr }

  if (valueStr.indexOf('/') > -1) {
    var parts = valueStr.split('/')
    result.attack = parseInt(parts[0]) || 0
    result.durability = parseInt(parts[1]) || 0
  } else {
    var num = parseInt(valueStr)
    if (!isNaN(num)) {
      result.cost = num
    }
  }
  return result
}

function getCardValueDisplay(card) {
  if (!card.value) return ''
  if (card.value.indexOf('/') > -1) {
    return card.attack + '/' + card.durability
  }
  return card.value
}

// ========== 搜索 ==========
function searchFilter(items, keyword, fields) {
  if (!keyword || !keyword.trim()) return items
  var kw = keyword.trim().toLowerCase()
  return items.filter(function(item) {
    return fields.some(function(field) {
      var val = item[field]
      return val && String(val).toLowerCase().indexOf(kw) > -1
    })
  })
}

// ========== 难度星标 ==========
function getDifficultyStars(count) {
  var stars = ''
  for (var i = 0; i < count; i++) stars += '⭐'
  return stars
}

function getDifficultyLabel(count) {
  var labels = {
    1: '入门',
    2: '简单',
    3: '中等',
    4: '困难',
    5: '极难'
  }
  return labels[count] || '未知'
}

// ========== 文本截断 ==========
function truncate(text, maxLen) {
  if (!text) return ''
  if (text.length <= maxLen) return text
  return text.substring(0, maxLen) + '...'
}

// ========== 卡牌效果关键字高亮 ==========
// 关键字按类型分组，不同颜色区分
var KEYWORD_LIST = [
  '运势', '占卜', '不破', '迅捷', '禁制', '引渡', '共鸣', '余烬',
  '易伤', '瞬发', '压轴', '破甲', '连击', '护主', '帷幕', '贯通',
  '腐蚀', '战技', '回响', '辎重', '连锁'
]

var KEYWORD_STYLE = {
  '破甲': 'kw-atk', '贯通': 'kw-atk', '腐蚀': 'kw-atk', '迅捷': 'kw-atk', '战技': 'kw-atk', '连击': 'kw-atk',
  '不破': 'kw-def', '帷幕': 'kw-def', '护主': 'kw-def',
  '占卜': 'kw-fortune', '运势': 'kw-fortune', '共鸣': 'kw-fortune', '引渡': 'kw-fortune', '余烬': 'kw-fortune', '回响': 'kw-fortune',
  '禁制': 'kw-special', '瞬发': 'kw-special', '压轴': 'kw-special', '易伤': 'kw-special', '辎重': 'kw-special', '连锁': 'kw-special'
}

function highlightEffect(text) {
  if (!text) return []
  var escaped = KEYWORD_LIST.map(function (k) {
    return k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  })
  var regex = new RegExp('(' + escaped.join('|') + ')', 'g')
  var parts = text.split(regex)
  return parts.filter(function (p) { return p }).map(function (p) {
    return { text: p, kwClass: KEYWORD_STYLE[p] || '' }
  })
}

module.exports = {
  getTierNum: getTierNum,
  getTierColor: getTierColor,
  getTierName: getTierName,
  getCategoryColor: getCategoryColor,
  getCategoryIcon: getCategoryIcon,
  parseCardValue: parseCardValue,
  getCardValueDisplay: getCardValueDisplay,
  searchFilter: searchFilter,
  getDifficultyStars: getDifficultyStars,
  getDifficultyLabel: getDifficultyLabel,
  truncate: truncate,
  highlightEffect: highlightEffect
}
