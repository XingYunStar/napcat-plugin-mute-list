// index.mjs（完整版，已增加调试日志）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  enableMute: true,
  muteUsers: '',
  whitelistGroups: '',
  blacklistGroups: '',
  muteDuration: 120,
  enableAssociateMute: false,
  associateMuteDuration: 120
};

let currentConfig = { ...DEFAULT_CONFIG };
let logger = null;
let selfId = '';
const startTime = Date.now();

// ---------- 配置读写 ----------
function normalizeConfig(config) {
  const fields = ['muteUsers', 'whitelistGroups', 'blacklistGroups'];
  fields.forEach(field => {
    if (typeof config[field] === 'string') {
      config[field] = config[field].split(',').map(s => s.trim()).filter(Boolean).join(',');
    } else {
      config[field] = '';
    }
  });

  const normalizeNumber = (val, defaultVal) => {
    if (typeof val === 'string') {
      const parsed = parseFloat(val);
      if (!isNaN(parsed) && parsed >= 0) return parsed;
    }
    if (typeof val === 'number' && !isNaN(val) && val >= 0) return val;
    return defaultVal;
  };

  config.muteDuration = normalizeNumber(config.muteDuration, DEFAULT_CONFIG.muteDuration);
  config.associateMuteDuration = normalizeNumber(config.associateMuteDuration, DEFAULT_CONFIG.associateMuteDuration);

  if (typeof config.enableAssociateMute !== 'boolean') {
    config.enableAssociateMute = false;
  }
}

function loadConfig(ctx) {
  try {
    if (fs.existsSync(ctx.configPath)) {
      const raw = fs.readFileSync(ctx.configPath, 'utf-8');
      const parsed = JSON.parse(raw);
      currentConfig = { ...DEFAULT_CONFIG, ...parsed };
    } else {
      currentConfig = { ...DEFAULT_CONFIG };
      saveConfig(ctx, currentConfig);
    }
  } catch (e) {
    logger?.warn('加载配置失败，使用默认配置', e);
    currentConfig = { ...DEFAULT_CONFIG };
  }
  normalizeConfig(currentConfig);
}

async function saveConfig(ctx, config) {
  currentConfig = { ...config };
  normalizeConfig(currentConfig);
  const dir = path.dirname(ctx.configPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(ctx.configPath, JSON.stringify(currentConfig, null, 2), 'utf-8');
}

// ---------- UI 构建 ----------
function buildConfigUI(ctx) {
  const NapCatConfig = ctx.NapCatConfig || globalThis.NapCatConfig;
  if (!NapCatConfig) {
    logger?.warn('NapCatConfig 未找到，使用简化 UI');
    return { type: 'html', content: '<p>配置界面不可用，请检查 NapCat 版本</p>' };
  }
  return NapCatConfig.combine(
    NapCatConfig.html('<h3>🔇 禁言列表插件</h3>'),
    NapCatConfig.boolean('enableMute', '总开关', DEFAULT_CONFIG.enableMute, '关闭后不执行禁言'),
    NapCatConfig.text('muteUsers', '禁言用户列表', DEFAULT_CONFIG.muteUsers, '逗号分隔的 QQ 号'),
    NapCatConfig.text('whitelistGroups', '群白名单', DEFAULT_CONFIG.whitelistGroups, '在这些群中一定禁言（优先）'),
    NapCatConfig.text('blacklistGroups', '群黑名单', DEFAULT_CONFIG.blacklistGroups, '在这些群中不禁言（白名单优先）'),
    NapCatConfig.text('muteDuration', '禁言时长（秒）', String(DEFAULT_CONFIG.muteDuration), '默认 120 秒'),
    NapCatConfig.html('<hr><h4>🔗 关联禁言</h4>'),
    NapCatConfig.boolean('enableAssociateMute', '启用关联禁言', DEFAULT_CONFIG.enableAssociateMute, '禁言触发者后，额外禁言其上一条消息的发送者'),
    NapCatConfig.text('associateMuteDuration', '关联禁言时长（秒）', String(DEFAULT_CONFIG.associateMuteDuration), '若不填写则使用主禁言时长')
  );
}

// ---------- 禁言执行 ----------
async function muteUser(ctx, event, duration, logPrefix = '') {
  try {
    await ctx.actions.call('set_group_ban', {
      group_id: String(event.group_id),
      user_id: String(event.user_id),
      duration: Math.floor(duration)
    }, ctx.adapterName, ctx.pluginManager.config);
    logger?.info(`${logPrefix}✅ 已禁言 ${event.user_id} 在群 ${event.group_id}，${duration} 秒`);
    return true;
  } catch (err) {
    if (err.message && err.message.includes('No data returned')) {
      logger?.info(`${logPrefix}✅ 已禁言 ${event.user_id} 在群 ${event.group_id}，${duration} 秒（API 未返回数据，但操作成功）`);
      return true;
    } else {
      logger?.error(`${logPrefix}❌ 禁言失败`, err);
      return false;
    }
  }
}

// ---------- 获取上一条消息的发送者（带详细日志，info级别） ----------
async function getPreviousSender(ctx, groupId, currentMsgId) {
  logger?.info(`[关联禁言] 开始获取群 ${groupId} 的历史消息，当前消息 ID: ${currentMsgId}`);
  try {
    const result = await ctx.actions.call('get_group_msg_history', {
      group_id: String(groupId),
      count: 5
    }, ctx.adapterName, ctx.pluginManager.config);

    logger?.info(`[关联禁言] get_group_msg_history 原始返回: ${JSON.stringify(result, null, 2)}`);

    let messages = result.messages || result || [];
    if (!Array.isArray(messages)) {
      logger?.warn(`[关联禁言] 获取到的消息不是数组，类型: ${typeof messages}`);
      messages = [];
    }

    logger?.info(`[关联禁言] 获取到 ${messages.length} 条消息`);

    if (messages.length === 0) {
      logger?.warn(`[关联禁言] 没有获取到任何历史消息，可能群内无消息或权限不足`);
      return null;
    }

    messages.forEach((msg, idx) => {
      const content = typeof msg.message === 'string' ? msg.message : JSON.stringify(msg.message).slice(0, 50);
      logger?.info(`[关联禁言] 消息[${idx}] ID: ${msg.message_id}, 发送者: ${msg.sender?.user_id}, 内容: ${content}`);
    });

    // 从后往前查找当前消息（因为消息列表是正序，从旧到新）
    let currentIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (String(messages[i].message_id) === String(currentMsgId)) {
        currentIndex = i;
        break;
      }
    }
    if (currentIndex === -1) {
      logger?.warn(`[关联禁言] 未找到当前消息 (ID: ${currentMsgId})`);
      return null;
    }

    // 上一条消息是前一个索引
    const prevIndex = currentIndex - 1;
    if (prevIndex < 0) {
      logger?.warn(`[关联禁言] 当前消息是第一条，没有上一条消息`);
      return null;
    }
    const prev = messages[prevIndex];

    const senderId = prev.sender?.user_id;
    if (!senderId) {
      logger?.warn(`[关联禁言] 上一条消息没有发送者信息`);
      return null;
    }

    const senderIdStr = String(senderId);
    logger?.info(`[关联禁言] 上一条消息发送者: ${senderIdStr}`);

    if (senderIdStr === selfId) {
      logger?.info(`[关联禁言] 上一条消息发送者是机器人自己 (${selfId})，跳过关联禁言`);
      return null;
    }

    return senderIdStr;
  } catch (e) {
    logger?.error(`[关联禁言] 获取上一条消息发送者失败:`, e);
    return null;
  }
}

// ---------- 消息处理 ----------
const plugin_onmessage = async (ctx, event) => {
  if (!currentConfig.enableMute) return;
  if (event.post_type !== 'message' || event.message_type !== 'group') return;

  const userId = String(event.user_id);
  const groupId = String(event.group_id);
  const muteList = currentConfig.muteUsers.split(',').filter(Boolean);
  if (muteList.length === 0 || !muteList.includes(userId)) return;

  const whitelist = currentConfig.whitelistGroups.split(',').filter(Boolean);
  const blacklist = currentConfig.blacklistGroups.split(',').filter(Boolean);

  let shouldMute = false;
  if (whitelist.length && whitelist.includes(groupId)) {
    shouldMute = true;
  } else if (blacklist.length === 0 || !blacklist.includes(groupId)) {
    shouldMute = true;
  }

  if (!shouldMute) {
    logger?.debug(`群 ${groupId} 不在白名单或在黑名单中，跳过`);
    return;
  }

  const duration = parseInt(currentConfig.muteDuration) || DEFAULT_CONFIG.muteDuration;
  // 执行主禁言
  const muted = await muteUser(ctx, { ...event, user_id: userId }, duration, '[主禁言] ');

  // ---------- 关联禁言 ----------
  if (muted && currentConfig.enableAssociateMute) {
    logger?.info(`[关联禁言] 主禁言成功，开始处理关联禁言`);
    const associateDuration = parseInt(currentConfig.associateMuteDuration) || duration;
    const prevSenderId = await getPreviousSender(ctx, groupId, event.message_id);

    if (prevSenderId) {
      if (prevSenderId === userId) {
        logger?.info(`[关联禁言] 上一条消息发送者与被禁言者相同 (${userId})，跳过关联禁言`);
      } else {
        logger?.info(`[关联禁言] 准备禁言上一条消息发送者: ${prevSenderId}`);
        await muteUser(ctx, { ...event, user_id: prevSenderId }, associateDuration, '[关联禁言] ');
      }
    } else {
      logger?.warn(`[关联禁言] 未获取到有效的上一条消息发送者，跳过关联禁言`);
    }
  } else if (muted && !currentConfig.enableAssociateMute) {
    logger?.debug(`[关联禁言] 关联禁言未启用，跳过`);
  }
};

// ---------- 辅助函数 ----------
function formatUptime(ms) {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}天 ${hours % 24}小时 ${minutes % 60}分钟`;
  if (hours > 0) return `${hours}小时 ${minutes % 60}分钟`;
  if (minutes > 0) return `${minutes}分钟 ${seconds % 60}秒`;
  return `${seconds}秒`;
}

function ensureDashboardFile() {
  const webuiDir = path.join(__dirname, 'webui');
  const htmlPath = path.join(webuiDir, 'dashboard.html');
  if (!fs.existsSync(webuiDir)) fs.mkdirSync(webuiDir, { recursive: true });
  if (!fs.existsSync(htmlPath)) {
    logger?.warn('webui/dashboard.html 不存在，请手动创建');
  }
}

// ---------- 插件生命周期 ----------
let plugin_config_ui = [];

const plugin_init = async (ctx) => {
  logger = ctx.logger;
  logger.info('🔧 禁言列表插件初始化开始');
  try {
    loadConfig(ctx);
    plugin_config_ui = buildConfigUI(ctx);

    try {
      const info = await ctx.actions.call('get_login_info', {}, ctx.adapterName, ctx.pluginManager.config);
      selfId = String(info.user_id);
      logger.info(`机器人 QQ: ${selfId}`);
    } catch (e) {
      logger.error('获取登录信息失败', e);
    }

    ensureDashboardFile();

    ctx.router.static('/static', path.join(__dirname, 'webui'));

    ctx.router.get('/status', (_req, res) => {
      res.json({
        code: 0,
        data: {
          pluginName: ctx.pluginName,
          uptime: formatUptime(Date.now() - startTime),
          platform: process.platform,
          arch: process.arch,
          selfId: selfId,
          config: currentConfig
        }
      });
    });

    ctx.router.get('/config', (_req, res) => {
      res.json({ code: 0, data: currentConfig });
    });

    ctx.router.post('/config', async (req, res) => {
      try {
        const newConfig = req.body;
        Object.assign(currentConfig, newConfig);
        await saveConfig(ctx, currentConfig);
        res.json({ code: 0, message: '配置已更新' });
      } catch (e) {
        res.status(500).json({ code: -1, message: e.message });
      }
    });

    ctx.router.page({
      path: 'dashboard',
      title: '禁言列表仪表盘',
      icon: '🔇',
      htmlFile: 'webui/dashboard.html',
      description: '查看禁言列表插件运行状态与配置'
    });

    logger.info('✅ WebUI 路由已注册');
    logger.info('✅ 禁言列表插件初始化成功');
  } catch (e) {
    logger.error('❌ 插件初始化失败', e);
    throw e;
  }
};

const plugin_get_config = async () => currentConfig;

const plugin_set_config = async (ctx, config) => {
  await saveConfig(ctx, config);
};

export {
  plugin_init,
  plugin_get_config,
  plugin_set_config,
  plugin_config_ui,
  plugin_onmessage
};