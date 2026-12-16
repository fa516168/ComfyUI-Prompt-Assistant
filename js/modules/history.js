/**
 * 历史记录管理器
 * 负责管理历史记录的显示和操作
 */

import { app } from "../../../../scripts/app.js";
import { logger } from '../utils/logger.js';
import { HistoryCacheService } from "../services/cache.js";
import { PopupManager } from "../utils/popupManager.js";
import { EventManager } from "../utils/eventManager.js";
import { UIToolkit } from "../utils/UIToolkit.js";
import { ResourceManager } from "../utils/resourceManager.js";
import { APIService } from "../services/api.js";
import { createConfirmPopup, createSelectGroup } from "./uiComponents.js";

/**
 * 历史记录管理器类
 * 管理历史记录弹窗和历史记录选择
 */
class HistoryManager {
    static popupInstance = null;
    static onCloseCallback = null;
    static currentNodeId = null;  // 当前节点ID
    static currentInputId = null; // 当前输入框ID
    static currentWidgetKey = null; // 当前widgetKey
    static eventCleanups = [];    // 事件清理函数数组
    static activeTooltip = null;  // 当前活动的 tooltip

    // 搜索相关状态 (小白：这里是保存搜索历史和翻页信息的)
    static searchQuery = '';
    static searchHistory = [];
    static currentPage = 1;
    static pageSize = 20;
    static isSearching = false;
    static debounceTimer = null;
    static filteredHistory = [];
    static deleteLock = false; // 删除锁定，防止连击

    // 收藏相关
    static favorites = new Set(); // 收藏的历史记录ID集合
    static FAVORITES_STORAGE_KEY = 'comfyui-prompt-assistant-favorites';
    static FAVORITES_BACKUP_KEY = 'comfyui-prompt-assistant-favorites-backup'; // 收藏备份key
    static FAVORITES_DIRTY = false; // 收藏数据是否有未保存的变更
    static FAVORITES_SAVE_INTERVAL = null; // 定时保存的定时器
    static isFavoritesInitialized = false; // 标记是否已初始化
    // 【性能优化】防抖定时器：1 秒内多次切换收藏仅触发 1 次后端写入（对齐 cache.js 同步队列）
    static FAVORITES_SAVE_DEBOUNCE_MS = 500; // 防抖 500 毫秒
    static _favoritesSaveDebounceTimer = null; // 防抖句柄
    static _favoritesSaveVersion = 0; // 保存版本号，防止旧回调覆盖新状态

    // 编辑日志
    static editHistory = [];
    static EDIT_HISTORY_STORAGE_KEY = 'comfyui-prompt-assistant-edit-history';

    // ======================================================
    // 【重要】ID 相关方法必须放在最前面定义！
    // 因为下面的静态初始化块需要用到这两个方法
    // ======================================================

    // 生成历史记录项的唯一ID
    static getItemId(item) {
        // 使用更稳定的方式生成ID，确保即使数据有小变化也能正确匹配
        // 确保各个部分都是字符串类型，避免类型不一致的问题
        const nodeId = String(item.node_id);
        const inputId = String(item.input_id);
        const timestamp = String(item.timestamp);
        return `${nodeId}|${inputId}|${timestamp}`;
    }
    
    // 辅助方法：将旧格式的ID转换为新格式（向后兼容）
    static normalizeItemId(itemId) {
        if (!itemId) return itemId;
        // 如果已经是新格式，直接返回
        if (itemId.includes('|')) return itemId;
        // 如果是旧格式，尝试转换
        const parts = itemId.split('-');
        if (parts.length === 3) {
            return `${parts[0]}|${parts[1]}|${parts[2]}`;
        }
        return itemId;
    }

    // ======================================================
    // 【后端持久化】硬盘文件读写辅助方法
    // 优先使用后端 API（真正写入硬盘，清浏览器缓存也不丢）
    // localStorage 仅作为断网/后端异常时的兜底
    // ======================================================

    // 从后端硬盘文件读取收藏列表
    static async _loadFavoritesFromBackend() {
        try {
            const url = APIService.getApiUrl('/history/favorites');
            logger.log(`[收藏功能] 🌐 尝试从后端硬盘读取收藏: ${url}`);
            const response = await fetch(url, {
                method: 'GET',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin'
            });
            if (!response.ok) {
                logger.warn(`[收藏功能] ⚠️ 后端读取响应异常: HTTP ${response.status}`);
                return null; // 返回 null 让调用方兜底
            }
            const result = await response.json();
            if (result && result.success === true && Array.isArray(result.favorites)) {
                const ids = result.favorites
                    .filter(id => id && String(id).trim() !== '')
                    .map(id => HistoryManager.normalizeItemId(String(id)));
                logger.log(`[收藏功能] ✅ 从后端硬盘读取成功，共 ${ids.length} 条收藏`);
                return ids;
            }
            logger.warn(`[收藏功能] ⚠️ 后端返回数据格式异常: ${JSON.stringify(result)}`);
            return null;
        } catch (e) {
            logger.warn(`[收藏功能] ⚠️ 从后端硬盘读取失败（可能断网或API未就绪），将使用 localStorage 兜底: ${e.message}`);
            return null; // 返回 null 让调用方兜底
        }
    }

    // 将收藏列表写入后端硬盘文件
    static async _saveFavoritesToBackend(idsArray) {
        try {
            const url = APIService.getApiUrl('/history/favorites');
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ favorites: idsArray })
            });
            if (!response.ok) {
                logger.warn(`[收藏功能] ⚠️ 后端保存响应异常: HTTP ${response.status}`);
                return false;
            }
            const result = await response.json();
            if (result && result.success === true) {
                logger.log(`[收藏功能] ✅ 已成功写入后端硬盘文件，共 ${idsArray.length} 条收藏`);
                return true;
            }
            logger.warn(`[收藏功能] ⚠️ 后端保存返回失败: ${JSON.stringify(result)}`);
            return false;
        } catch (e) {
            logger.warn(`[收藏功能] ⚠️ 写入后端硬盘失败（可能断网或API未就绪）: ${e.message}`);
            return false;
        }
    }

    // ======================================================
    // 静态初始化块：模块加载时立即执行
    // 注意：这里全部使用 HistoryManager.xxx 访问，不使用 this
    // 避免 this 指向不明确导致的错误
    // ======================================================
    static {
        try {
            logger.log('[收藏功能] 🔄 静态初始化：立即加载收藏数据...');

            // ---- 1. 从 localStorage 读取主数据和备份数据 ----
            const storageKey = HistoryManager.FAVORITES_STORAGE_KEY;
            const backupKey = HistoryManager.FAVORITES_BACKUP_KEY;
            const storedMain = localStorage.getItem(storageKey);
            const storedBackup = localStorage.getItem(backupKey);
            logger.log(`[收藏功能] 📦 主存储 key=[${storageKey}], 数据: ${storedMain}`);
            logger.log(`[收藏功能] 📦 备份存储 key=[${backupKey}], 数据: ${storedBackup}`);

            // ---- 2. 分别解析主数据和备份数据，并归一化 ID ----
            const parseIds = (rawLabel, rawData) => {
                if (!rawData || rawData.trim() === '') {
                    logger.log(`[收藏功能] ℹ️ ${rawLabel} 没有数据`);
                    return [];
                }
                try {
                    const parsed = JSON.parse(rawData);
                    logger.log(`[收藏功能] 🔍 ${rawLabel} 解析后类型: ${Array.isArray(parsed) ? '数组' : typeof parsed}, 长度: ${Array.isArray(parsed) ? parsed.length : 'N/A'}`);
                    if (Array.isArray(parsed)) {
                        return parsed
                            .filter(id => id && String(id).trim() !== '')
                            .map(id => HistoryManager.normalizeItemId(String(id)));
                    }
                    logger.warn(`[收藏功能] ⚠️ ${rawLabel} 数据格式不是数组，跳过`);
                    return [];
                } catch (parseError) {
                    logger.error(`[收藏功能] ❌ ${rawLabel} 解析失败:`, parseError);
                    return [];
                }
            };

            const mainIds = parseIds('主存储', storedMain);
            const backupIds = parseIds('备份存储', storedBackup);

            // ---- 3. 合并两份数据（取并集，主数据优先）----
            const mergedSet = new Set();
            mainIds.forEach(id => mergedSet.add(id));
            backupIds.forEach(id => mergedSet.add(id));
            const mergedIds = [...mergedSet];

            // 备份中有额外数据时打日志提示
            if (backupIds.length > mainIds.length || mergedIds.length > mainIds.length) {
                logger.log(`[收藏功能] 🛡️ 备份恢复生效：主=${mainIds.length}条, 备份=${backupIds.length}条, 合并后=${mergedIds.length}条`);
            }

            // ---- 4. 赋值给静态变量并标记初始化完成 ----
            HistoryManager.favorites = new Set(mergedIds);
            HistoryManager.isFavoritesInitialized = true;
            HistoryManager.FAVORITES_DIRTY = false;

            logger.log(`[收藏功能] ✅ 静态初始化完成！当前收藏数量: ${HistoryManager.favorites.size} 条`);
            logger.log(`[收藏功能] 📋 收藏 ID 列表: ${[...HistoryManager.favorites].join(' / ') || '(空)'}`);

            // ---- 5. 注册页面卸载时的兜底保存 ----
            // (小白：用 beforeunload + pagehide，避免触发浏览器 "unload is not allowed" Violation 警告)
            try {
                const saveOnUnload = () => {
                    try {
                        HistoryManager.saveFavorites(true); // true = 静默模式，不打日志
                    } catch (err) {
                        // 卸载时不打日志，避免控制台干扰
                    }
                };
                window.addEventListener('beforeunload', saveOnUnload);
                // pagehide 是现代浏览器推荐的替代方案（Safari/iOS/Chrome 都兼容，不触发 Violation）
                window.addEventListener('pagehide', saveOnUnload);
            } catch (evtErr) {
                logger.warn('[收藏功能] ⚠️ 注册卸载事件失败:', evtErr);
            }

            // ---- 6. 启动定时保存（每10秒检查一次，有变更就保存）----
            try {
                HistoryManager.FAVORITES_SAVE_INTERVAL = setInterval(() => {
                    if (HistoryManager.FAVORITES_DIRTY) {
                        try {
                            logger.log('[收藏功能] ⏰ 定时保存：检测到有未保存变更，正在写入后端硬盘 + localStorage...');
                            // tryBackend=true：定时保存是兜底机制，要努力把数据同步到硬盘
                            HistoryManager.saveFavorites(true, true);
                        } catch (saveErr) {
                            logger.warn('[收藏功能] ⚠️ 定时保存失败:', saveErr);
                        }
                    }
                }, 10000); // 每10秒检查一次
                logger.log('[收藏功能] ⏰ 定时保存机制已启动（每10秒检查）');
            } catch (timerErr) {
                logger.warn('[收藏功能] ⚠️ 启动定时保存失败:', timerErr);
            }
        } catch (e) {
            // 任何异常都兜底，确保收藏功能可用
            logger.error('[收藏功能] 💥 静态初始化发生严重异常:', e);
            HistoryManager.favorites = new Set();
            HistoryManager.isFavoritesInitialized = true;
            HistoryManager.FAVORITES_DIRTY = false;
        }
    }

    // 初始化收藏数据（备用方法 + 支持强制重新加载）
    // 【重要】同步先用 localStorage 填充，再异步从后端硬盘文件合并。
    // 这样既保证打开弹窗时立即能用，又保证后端硬盘的数据不丢。
    static initFavorites(force = false) {
        try {
            // 如果已经初始化过了，并且不是强制模式，就不再重复初始化
            if (HistoryManager.isFavoritesInitialized && !force) {
                logger.log('[收藏功能] ℹ️ initFavorites：已初始化，跳过（如需强制重加载请传 force=true）');
                // 但还是异步尝试与后端合并（防止新启动时错过了首次合并）
                HistoryManager._mergeFavoritesFromBackendInBackground();
                return;
            }

            logger.log(`[收藏功能] 🔄 initFavorites 开始加载数据 (force=${force})...`);

            // ---- 1. 先用 localStorage 主备两份数据同步加载（保证页面打开立即可用）----
            const storageKey = HistoryManager.FAVORITES_STORAGE_KEY;
            const backupKey = HistoryManager.FAVORITES_BACKUP_KEY;
            const storedMain = localStorage.getItem(storageKey);
            const storedBackup = localStorage.getItem(backupKey);

            const parseIds = (rawLabel, rawData) => {
                if (!rawData || rawData.trim() === '') return [];
                try {
                    const parsed = JSON.parse(rawData);
                    if (Array.isArray(parsed)) {
                        return parsed
                            .filter(id => id && String(id).trim() !== '')
                            .map(id => HistoryManager.normalizeItemId(String(id)));
                    }
                    logger.warn(`[收藏功能] ⚠️ ${rawLabel} 数据格式不是数组，跳过`);
                    return [];
                } catch (parseError) {
                    logger.error(`[收藏功能] ❌ ${rawLabel} 解析失败:`, parseError);
                    return [];
                }
            };

            const mainIds = parseIds('主存储', storedMain);
            const backupIds = parseIds('备份存储', storedBackup);

            // 合并 localStorage 两份
            const mergedSet = new Set();
            mainIds.forEach(id => mergedSet.add(id));
            backupIds.forEach(id => mergedSet.add(id));
            const localMerged = [...mergedSet];

            HistoryManager.favorites = new Set(localMerged);
            HistoryManager.isFavoritesInitialized = true;
            HistoryManager.FAVORITES_DIRTY = false;

            logger.log(`[收藏功能] ✅ initFavorites 本地加载完成！当前收藏数量: ${HistoryManager.favorites.size} 条`);

            // ---- 2. 异步从后端硬盘文件读取并合并（让真正持久化的数据不丢）----
            HistoryManager._mergeFavoritesFromBackendInBackground();
        } catch (e) {
            logger.error('[收藏功能] ❌ initFavorites 加载收藏失败:', e);
            HistoryManager.favorites = new Set();
            HistoryManager.isFavoritesInitialized = true;
            HistoryManager.FAVORITES_DIRTY = false;
        }
    }

    // 后台异步从后端硬盘加载收藏，并与当前内存中的收藏取并集
    // 这样即使启动时 API 还没准备好，也能在稍后自动把硬盘数据合并进来
    static async _mergeFavoritesFromBackendInBackground() {
        try {
            logger.log('[收藏功能] 🌐 后台合并：正在从后端硬盘文件读取收藏数据...');
            const backendIds = await HistoryManager._loadFavoritesFromBackend();
            if (backendIds === null) {
                logger.log('[收藏功能] ℹ️ 后台合并：后端读取失败，保持当前内存数据（下次重试）');
                return;
            }

            // 与当前内存中的收藏取并集（本地+硬盘两者都保留，绝不丢数据）
            const currentIds = [...HistoryManager.favorites];
            const mergedSet = new Set();
            currentIds.forEach(id => mergedSet.add(id));
            backendIds.forEach(id => mergedSet.add(id));
            const mergedIds = [...mergedSet];

            const backendExtra = mergedIds.length - currentIds.length;
            if (backendExtra > 0) {
                logger.log(`[收藏功能] 🛡️ 后台合并：从后端硬盘恢复了 ${backendExtra} 条之前丢失的收藏！合并后共 ${mergedIds.length} 条`);
                HistoryManager.favorites = new Set(mergedIds);
                // 合并后立刻写回 localStorage 和后端，保证两边同步一致
                HistoryManager.FAVORITES_DIRTY = true;
                try {
                    await HistoryManager.saveFavorites(false, true);
                } catch (sErr) { /* ignore */ }
            } else {
                logger.log(`[收藏功能] ✅ 后台合并：后端硬盘数据与本地一致（${mergedIds.length} 条），无需变更`);
                // 如果后端为空但本地有，把本地数据同步回后端（防止首次升级时后端空着）
                if (backendIds.length === 0 && currentIds.length > 0) {
                    logger.log('[收藏功能] 📥 后台合并：后端硬盘为空，将本地收藏同步至后端...');
                    HistoryManager.FAVORITES_DIRTY = true;
                    try {
                        await HistoryManager.saveFavorites(true, true);
                    } catch (sErr) { /* ignore */ }
                }
            }
        } catch (e) {
            logger.warn('[收藏功能] ⚠️ 后台合并发生异常（不影响当前使用，下次重试）:', e);
        }
    }

    // 【性能版】保存收藏数据
    // 对齐 cache.js 的异步策略：
    //   - localStorage 主存储：同步立即写入（保证刷新不丢）
    //   - localStorage 备份存储：异步 setTimeout 写入（让出主事件循环，不卡点击）
    //   - 后端硬盘写入：通过防抖调度，1 秒内多次收藏只发 1 次请求（连点 N 次也只合并成 1 次 API）
    //
    // 参数：
    //   silent = true  不输出日志（用于页面卸载等静默场景）
    //   tryBackend = true  同步写入后端硬盘 JSON（真正的持久化）
    //   debounce = true  启用防抖（用户点击场景用 true；定时保存 / beforeunload 兜底用 false）
    static async saveFavorites(silent = false, tryBackend = false, debounce = false) {
        try {
            const idsArray = [...HistoryManager.favorites];
            const dataToSave = JSON.stringify(idsArray);

            if (!silent) {
                logger.log(`[收藏功能] 💾 准备保存收藏 -> 数量: ${idsArray.length} 条, tryBackend=${tryBackend}`);
            }

            // ============== 第一层：localStorage 主存储（同步写，保证刷新不丢） ==============
            const storageKey = HistoryManager.FAVORITES_STORAGE_KEY;
            const backupKey = HistoryManager.FAVORITES_BACKUP_KEY;
            try {
                localStorage.setItem(storageKey, dataToSave);
            } catch (werr) {
                logger.error(`[收藏功能] ❌ localStorage 主存储写入失败:`, werr);
            }

            // ============== 第一层的备份：异步 setTimeout（对齐 cache.js saveAllHistory L383） ==============
            setTimeout(() => {
                try {
                    localStorage.setItem(backupKey, dataToSave);
                    if (!silent) {
                        logger.log(`[收藏功能] ✅ localStorage 写入成功（主+备双份）`);
                    }
                } catch (bErr) {
                    logger.warn(`[收藏功能] ⚠️ localStorage 备份写入失败（定时保存会重试）:`, bErr);
                }
            }, 0);

            // ============== 第二层：后端硬盘 JSON（清浏览器缓存也不丢） ==============
            let backendOk = false;
            if (tryBackend) {
                // 防抖模式（用户点击场景）→ 合并多次点击，只发最后一次请求
                if (debounce) {
                    HistoryManager.FAVORITES_DIRTY = true;
                    HistoryManager._favoritesSaveVersion += 1;
                    const expectedVersion = HistoryManager._favoritesSaveVersion;

                    if (HistoryManager._favoritesSaveDebounceTimer) {
                        clearTimeout(HistoryManager._favoritesSaveDebounceTimer);
                    }
                    HistoryManager._favoritesSaveDebounceTimer = setTimeout(async () => {
                        if (expectedVersion !== HistoryManager._favoritesSaveVersion) {
                            return;
                        }
                        try {
                            const latestIds = [...HistoryManager.favorites];
                            if (!silent) logger.log(`[收藏功能] 写入后端硬盘文件（持久化）...`);
                            backendOk = await HistoryManager._saveFavoritesToBackend(latestIds);
                            if (backendOk && expectedVersion === HistoryManager._favoritesSaveVersion) {
                                HistoryManager.FAVORITES_DIRTY = false;
                                if (!silent) {
                                    logger.log(`[收藏功能] ✅ 已成功写入后端硬盘文件，共 ${latestIds.length} 条收藏`);
                                    logger.log(`[收藏功能] 双写完成！localStorage + 后端硬盘都已保存，共 ${latestIds.length} 条`);
                                }
                            }
                        } catch (bErr) {
                            logger.warn(`[收藏功能] ⚠️ 写入后端失败（定时保存会重试）:`, bErr);
                        }
                    }, HistoryManager.FAVORITES_SAVE_DEBOUNCE_MS);

                    if (!silent) {
                        logger.log(`[收藏功能] (性能优化：防抖合并生效，${HistoryManager.FAVORITES_SAVE_DEBOUNCE_MS}ms 内连点只发最后一次请求)`);
                    }
                    return;
                }

                // 非防抖模式（定时保存/启动合并/页面卸载兜底）→ 立刻请求后端，不防抖
                try {
                    if (!silent) logger.log(`[收藏功能] 写入后端硬盘文件（持久化）...`);
                    backendOk = await HistoryManager._saveFavoritesToBackend(idsArray);
                    if (backendOk && !silent) {
                        logger.log(`[收藏功能] ✅ 已成功写入后端硬盘文件，共 ${idsArray.length} 条收藏`);
                    }
                } catch (berr) {
                    logger.warn(`[收藏功能] ⚠️ 写入后端失败（定时保存会重试）:`, berr);
                    backendOk = false;
                }
            }

            // debounce=false 模式下的脏标记处理
            if (tryBackend && !debounce) {
                if (backendOk) {
                    HistoryManager.FAVORITES_DIRTY = false;
                    if (!silent) {
                        logger.log(`[收藏功能] 双写完成！localStorage + 后端硬盘都已保存，共 ${idsArray.length} 条`);
                        logger.log(`[收藏功能] 当前收藏 ID: ${idsArray.join(' / ') || '(空)'}`);
                    }
                } else {
                    HistoryManager.FAVORITES_DIRTY = true;
                    logger.log(`[收藏功能] localStorage 已保存，后端暂未写入，10 秒后定时保存自动重试后端`);
                }
            }
        } catch (e) {
            logger.error('[收藏功能] ❌ saveFavorites 保存收藏失败:', e);
        }
    }

    // 切换收藏状态
    static toggleFavorite(itemId) {
        try {
            // 确保已初始化（极端情况下的兜底）
            if (!HistoryManager.isFavoritesInitialized) {
                logger.warn(`[收藏功能] ⚠️ toggleFavorite：收藏功能未初始化，先调用 initFavorites`);
                HistoryManager.initFavorites(true);
            }

            // 归一化ID（同时转为字符串防止类型问题）
            const normalizedId = HistoryManager.normalizeItemId(String(itemId));

            logger.log(`[收藏功能] 🔄 toggleFavorite 切换收藏状态`);
            logger.log(`[收藏功能]    原始 ID: ${itemId}`);
            logger.log(`[收藏功能]    归一化 ID: ${normalizedId}`);
            logger.log(`[收藏功能]    切换前是否在收藏中: ${HistoryManager.favorites.has(normalizedId)}`);

            let newState;
            if (HistoryManager.favorites.has(normalizedId)) {
                HistoryManager.favorites.delete(normalizedId);
                newState = false;
                logger.log(`[收藏功能] 👉 操作结果：已取消收藏`);
            } else {
                HistoryManager.favorites.add(normalizedId);
                newState = true;
                logger.log(`[收藏功能] 👉 操作结果：已添加收藏`);
            }
            logger.log(`[收藏功能]    切换后 Set 大小: ${HistoryManager.favorites.size}`);

            // 【性能版】标记脏数据 + 调用保存：
            //   localStorage 主存储同步写（刷新立刻生效）
            //   后端硬盘写入通过防抖合并（连点不卡，请求只发 1 次）
            HistoryManager.FAVORITES_DIRTY = true;
            HistoryManager.saveFavorites(false, true, true); // 最后一个参数 true = 启用防抖（对齐 cache.js 同步队列思路）

            return newState;
        } catch (e) {
            logger.error('[收藏功能] ❌ toggleFavorite 异常:', e);
            return false;
        }
    }

    // 检查是否已收藏
    static isFavorite(itemId) {
        try {
            // 兜底初始化
            if (!HistoryManager.isFavoritesInitialized) {
                logger.warn(`[收藏功能] ⚠️ isFavorite：收藏功能未初始化，先调用 initFavorites`);
                HistoryManager.initFavorites(true);
            }

            const normalizedId = HistoryManager.normalizeItemId(String(itemId));
            const result = HistoryManager.favorites.has(normalizedId);

            logger.log(`[收藏功能] 🔍 isFavorite 检查: 原始ID=${itemId}, 归一化ID=${normalizedId}, 结果=${result}`);
            return result;
        } catch (e) {
            logger.error('[收藏功能] ❌ isFavorite 异常:', e);
            return false;
        }
    }

    // 保存编辑记录
    static addEditHistory(oldItem, newContent) {
        try {
            const editRecord = {
                oldContent: oldItem.content,
                newContent: newContent,
                nodeId: oldItem.node_id,
                inputId: oldItem.input_id,
                timestamp: Date.now(),
                originalTimestamp: oldItem.timestamp
            };
            
            HistoryManager.editHistory.push(editRecord);
            // 只保留最近100条编辑记录
            if (HistoryManager.editHistory.length > 100) {
                HistoryManager.editHistory.shift();
            }
            localStorage.setItem(HistoryManager.EDIT_HISTORY_STORAGE_KEY, JSON.stringify(HistoryManager.editHistory));
        } catch (e) {
            console.error('Failed to save edit history:', e);
        }
    }

    // 初始化编辑日志
    static initEditHistory() {
        try {
            const stored = localStorage.getItem(HistoryManager.EDIT_HISTORY_STORAGE_KEY);
            if (stored) {
                HistoryManager.editHistory = JSON.parse(stored);
            }
        } catch (e) {
            console.error('Failed to load edit history:', e);
        }
    }

    /**
     * 显示历史记录弹窗
     */
    static async showHistoryPopup(params) {
        const { anchorButton, nodeId, inputId, onClose } = params;

        try {
            // 保存数据
            HistoryManager.currentNodeId = nodeId;
            HistoryManager.currentInputId = inputId;
            HistoryManager.currentWidgetKey = params.widgetKey || null;

            // logger.debug(`历史弹窗 | 触发显示 | 节点:${nodeId} | 输入框:${inputId}`);

            // 清理现有事件监听
            HistoryManager._cleanupEvents();

            // 初始化收藏和编辑历史数据
            // 每次打开弹窗都强制重新加载，确保 localStorage 最新数据能读进来
            HistoryManager.initFavorites(true);
            HistoryManager.initEditHistory();

            logger.debug(`历史弹窗 | showHistoryPopup | 强制与服务器同步历史记录...`);
            await HistoryCacheService.syncWithServer();
            logger.debug(`历史弹窗 | showHistoryPopup | 同步完成`);

            // 获取历史数据
            const historyList = HistoryCacheService.getHistoryList({
                nodeId: nodeId,
                limit: 200,  // 增加限制以确保有足够的历史数据进行搜索和分组
                workflowId: app.graph?._workflow_id
            });
            logger.debug(`历史弹窗 | showHistoryPopup | 获取到历史数据 (${historyList.length} 条):`, historyList);

            // 创建新弹窗
            const popup = HistoryManager._createHistoryPopup({ historyList, nodeId });
            HistoryManager.popupInstance = popup;

            // 使用PopupManager显示弹窗
            await PopupManager.showPopup({
                popup: popup,
                anchorButton: anchorButton,
                buttonInfo: params.buttonInfo,
                forceDirection: 'down', // 强制向下弹出，满足用户需求
                center: true,           // 居中显示 (小白：按要求开启居中显示)
                onClose: () => {
                    // 清理事件监听
                    HistoryManager._cleanupEvents();
                    // 执行传入的关闭回调
                    if (typeof onClose === 'function') {
                        onClose();
                    }
                }
            });

            // logger.debug(`历史弹窗 | 结果:显示成功 | 节点:${nodeId}`);
        } catch (error) {
            logger.error(`历史弹窗 | 结果:失败 | 错误:${error.message}`);
            HistoryManager._cleanupAll();
        }
    }

    /**
     * 隐藏历史记录弹窗
     */
    static hideHistoryPopup() {
        // 清理事件监听
        HistoryManager._cleanupEvents();

        // 使用PopupManager关闭所有弹窗
        PopupManager.closeAllPopups();
    }

    /**
     * 清理所有事件监听
     */
    static _cleanupEvents() {
        // 执行并清空所有事件清理函数
        if (HistoryManager.eventCleanups.length > 0) {
            HistoryManager.eventCleanups.forEach(cleanup => {
                if (typeof cleanup === 'function') {
                    cleanup();
                }
            });
            HistoryManager.eventCleanups = [];
        }
    }

    /**
     * 强制清理所有相关资源
     */
    static _cleanupAll() {
        // 清理事件监听
        HistoryManager._cleanupEvents();

        // 使用PopupManager关闭所有弹窗
        PopupManager.closeAllPopups();
    }

    /**
     * 创建搜索栏 (小白：在弹窗顶部加一个搜索框)
     */
    static _createSearchBar(allHistory, onSearch) {
        const container = document.createElement('div');
        container.className = 'popup_search_container';

        const wrapper = document.createElement('div');
        wrapper.className = 'popup_search_input_wrapper';

        // 搜索图标
        const searchIcon = ResourceManager.getIcon('icon-tag.svg');
        if (searchIcon) {
            // 小白：保留 svg-icon 原始类，再额外追加搜索图标类，避免把 SVG 的基础样式覆盖丢失。
            searchIcon.classList.add('popup_search_icon');
            searchIcon.style.color = '#9ca3af';
            searchIcon.style.opacity = '1';
            wrapper.appendChild(searchIcon);
        }

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'popup_search_input';
        input.placeholder = '搜索...'; // 缩短占位符
        input.value = HistoryManager.searchQuery;
        
        // 设置搜索框容器宽度，确保它真的变窄 (小白：要把外面那个框也收窄，不然光改输入框没用)
        wrapper.style.width = '250px'; 
        input.style.width = '100%'; 
        input.style.minWidth = '100px';

        // 清除按钮 (小白：使用 Material Design 风格的叉叉图标)
        const clearBtn = document.createElement('div');
        clearBtn.className = 'popup_search_clear_btn';
        clearBtn.title = '清空搜索'; // 添加悬停提示 (小白：鼠标放上去会显示“清空搜索”)
        clearBtn.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" height="24px" viewBox="0 0 24 24" width="24px" fill="currentColor">
                <path d="M0 0h24v24H0V0z" fill="none"/>
                <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12 19 6.41z"/>
            </svg>
        `;
        // 不再设置 display: none，而是始终可见 (小白：按要求移除 display: none)

        // 加载指示器 (小白：搜索时转圈圈)
        const loadingIndicator = document.createElement('div');
        loadingIndicator.className = 'popup_search_loading';

        // 建议列表容器
        const suggestions = document.createElement('div');
        suggestions.className = 'popup_search_suggestions';

        wrapper.appendChild(input);
        wrapper.appendChild(clearBtn);
        wrapper.appendChild(loadingIndicator);
        wrapper.appendChild(suggestions);
        container.appendChild(wrapper);

        // 从本地存储读取搜索历史 (小白：记住你之前搜过什么)
        HistoryManager.searchHistory = JSON.parse(localStorage.getItem('comfyui_prompt_history_search') || '[]');

        // 统一控制清除按钮状态，避免不同输入场景下状态不同步
        const updateClearButtonState = (value) => {
            const hasContent = String(value || '').length > 0;
            clearBtn.classList.toggle('has_content', hasContent);
            clearBtn.style.visibility = hasContent ? 'visible' : 'hidden';
            clearBtn.style.pointerEvents = hasContent ? 'auto' : 'none';
        };

        // 初始显示逻辑 (小白：一打开如果有字就得把叉叉调亮)
        updateClearButtonState(HistoryManager.searchQuery);

        // 输入事件处理 (防抖)
        const inputHandler = (e) => {
            const query = e.target.value;
            HistoryManager.searchQuery = query; // 保留原始空格，用于图标判断
            
            // 只要输入框里有东西（包括空格），就让清除按钮变亮 (小白：通过 has_content 控制亮度)
            updateClearButtonState(query);

            if (HistoryManager.debounceTimer) clearTimeout(HistoryManager.debounceTimer);
            
            const trimmedQuery = query.trim();
            if (trimmedQuery) {
                loadingIndicator.style.display = 'block';
                HistoryManager.debounceTimer = setTimeout(() => {
                    loadingIndicator.style.display = 'none';
                    HistoryManager._performSearch(trimmedQuery, allHistory, onSearch);
                    HistoryManager._showSuggestions(trimmedQuery, suggestions, allHistory, input, onSearch, updateClearButtonState);
                }, 300);
            } else {
                loadingIndicator.style.display = 'none';
                HistoryManager._performSearch('', allHistory, onSearch);
                // 如果是手动删空的，显示最近历史
                HistoryManager._showSuggestions('', suggestions, allHistory, input, onSearch, updateClearButtonState);
            }
        };

        const inputCleanup = EventManager.addDOMListener(input, 'input', inputHandler);
        const changeCleanup = EventManager.addDOMListener(input, 'change', (e) => {
            updateClearButtonState(e.target.value);
        });
        const keyupCleanup = EventManager.addDOMListener(input, 'keyup', (e) => {
            updateClearButtonState(e.target.value);
        });
        const compositionEndCleanup = EventManager.addDOMListener(input, 'compositionend', (e) => {
            HistoryManager.searchQuery = e.target.value;
            updateClearButtonState(e.target.value);
        });

        // 绑定搜索框回车事件 (小白：按回车键直接保存搜索历史)
        const keydownCleanup = EventManager.addDOMListener(input, 'keydown', (e) => {
            if (e.key === 'Enter') {
                const query = input.value.trim();
                if (query) {
                    HistoryManager._saveSearchHistory(query);
                    HistoryManager._performSearch(query, allHistory, onSearch);
                    suggestions.classList.remove('visible');
                    // 如果有选中的项可以处理，否则只是关闭建议
                }
            }
        });

        const focusCleanup = EventManager.addDOMListener(input, 'focus', () => {
            updateClearButtonState(input.value);
            // 如果输入框为空且有历史，显示历史
            if (!input.value.trim() && HistoryManager.searchHistory.length > 0) {
                HistoryManager._showSuggestions('', suggestions, allHistory, input, onSearch, updateClearButtonState);
            } else if (HistoryManager.searchQuery) {
                HistoryManager._showSuggestions(HistoryManager.searchQuery, suggestions, allHistory, input, onSearch, updateClearButtonState);
            }
        });

        const clearCleanup = EventManager.addDOMListener(clearBtn, 'click', (e) => {
            e.stopPropagation(); // 防止点击事件冒泡
            input.value = '';
            HistoryManager.searchQuery = '';
            updateClearButtonState('');
            
            // 重新显示最近搜索历史 (小白：清空后，自动把之前的历史记录弹出来，不用再点一下)
            HistoryManager._showSuggestions('', suggestions, allHistory, input, onSearch, updateClearButtonState);
            
            HistoryManager._performSearch('', allHistory, onSearch);
            input.focus();
        });

        // 点击外部关闭建议列表
        const docCleanup = EventManager.addDOMListener(document, 'mousedown', (e) => {
            if (!container.contains(e.target)) {
                suggestions.classList.remove('visible');
            }
        });

        HistoryManager.eventCleanups.push(inputCleanup, changeCleanup, keyupCleanup, compositionEndCleanup, keydownCleanup, focusCleanup, clearCleanup, docCleanup);

        return container;
    }

    /**
     * 保存搜索历史到本地
     */
    static _saveSearchHistory(query) {
        if (!query) return;
        let history = JSON.parse(localStorage.getItem('comfyui_prompt_history_search') || '[]');
        // 放在最前面，去重，只留10条
        history = [query, ...history.filter(h => h !== query)].slice(0, 10);
        HistoryManager.searchHistory = history;
        localStorage.setItem('comfyui_prompt_history_search', JSON.stringify(history));
    }

    /**
     * 执行搜索过滤
     */
    static _performSearch(query, allHistory, onSearch) {
        HistoryManager.searchQuery = query;
        if (!query) {
            HistoryManager.isSearching = false;
            HistoryManager.filteredHistory = [];
        } else {
            HistoryManager.isSearching = true;
            const lowerQuery = query.toLowerCase();
            HistoryManager.filteredHistory = allHistory.filter(item =>
                (item.content && item.content.toLowerCase().includes(lowerQuery)) ||
                (item.input_id && item.input_id.toLowerCase().includes(lowerQuery)) ||
                (item.node_id && String(item.node_id).toLowerCase().includes(lowerQuery)) ||
                (item.operation_type && item.operation_type.toLowerCase().includes(lowerQuery))
            );
        }
        HistoryManager.currentPage = 1;
        onSearch();
    }

    /**
     * 从本地存储中删除指定的搜索历史
     */
    static _deleteSearchHistory(query) {
        if (!query) return;
        let history = JSON.parse(localStorage.getItem('comfyui_prompt_history_search') || '[]');
        history = history.filter(h => h !== query);
        HistoryManager.searchHistory = history;
        localStorage.setItem('comfyui_prompt_history_search', JSON.stringify(history));
    }

    /**
     * 显示搜索建议 (小白：输入时弹出的提示列表)
     */
    static _showSuggestions(query, container, allHistory, input, onSearch, updateClearButtonState = null) {
        if (!container) return;

        container.innerHTML = '';
        let items = [];

        if (!query) {
            // 显示最近搜索历史
            items = HistoryManager.searchHistory.map(h => ({ text: h, type: 'history' }));
        } else {
            // 显示匹配建议
            const lowerQuery = query.toLowerCase();
            const suggestions = new Set();
            
            allHistory.forEach(item => {
                if (item.content && item.content.toLowerCase().includes(lowerQuery)) {
                    // 拆分词组找匹配
                    const words = item.content.split(/[,，\s\n]+/)
                        .filter(w => w.trim().toLowerCase().includes(lowerQuery));
                    words.forEach(w => {
                        if (w.length < 50) suggestions.add(w.trim());
                    });
                }
            });
            
            items = Array.from(suggestions).slice(0, 6).map(s => ({ text: s, type: 'suggestion' }));
        }

        if (items.length === 0) {
            container.classList.remove('visible');
            return;
        }

        items.forEach(item => {
            const div = document.createElement('div');
            div.className = 'suggestion_item';
            
            // 内容区域（图标+文字）
            const content = document.createElement('div');
            content.className = 'suggestion_content';

            // 小白：优先使用项目内 SVG 图标，避免 PrimeIcons 字体图标被主题渲染得发灰。
            let icon = ResourceManager.getIcon(item.type === 'history' ? 'icon-history.svg' : 'icon-tag.svg');
            if (icon) {
                icon.classList.add('history_icon', 'history_icon_svg');
                icon.setAttribute('aria-hidden', 'true');
                icon.style.color = '#9ca3af';
                icon.style.opacity = '1';
            } else {
                icon = document.createElement('span');
                icon.className = `history_icon pi ${item.type === 'history' ? 'pi-history' : 'pi-search'}`;
                icon.setAttribute('aria-hidden', 'true');
                icon.style.color = '#9ca3af';
                icon.style.opacity = '1';
            }
            
            const text = document.createElement('span');
            text.className = 'suggestion_text';
            text.textContent = item.text;
            
            content.appendChild(icon);
            content.appendChild(text);
            div.appendChild(content);

            // 如果是历史记录，右边增加删除按钮 (小白：按要求增加的“删除×”)
            if (item.type === 'history') {
                const deleteBtn = document.createElement('div');
                deleteBtn.className = 'suggestion_delete_btn';
                deleteBtn.title = '删除此条记录';
                deleteBtn.innerHTML = `
                    <svg xmlns="http://www.w3.org/2000/svg" height="16px" viewBox="0 0 24 24" width="16px" fill="currentColor">
                        <path d="M0 0h24v24H0V0z" fill="none"/>
                        <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12 19 6.41z"/>
                    </svg>
                `;

                // 绑定删除点击事件
                const delCleanup = EventManager.addDOMListener(deleteBtn, 'mousedown', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    HistoryManager._deleteSearchHistory(item.text);
                    // 刷新建议列表
                    HistoryManager._showSuggestions(query, container, allHistory, input, onSearch, updateClearButtonState);
                });
                HistoryManager.eventCleanups.push(delCleanup);
                div.appendChild(deleteBtn);
            }

            // 绑定建议项点击事件
            const clickCleanup = EventManager.addDOMListener(content, 'mousedown', (e) => {
                e.preventDefault();
                input.value = item.text;
                HistoryManager.searchQuery = item.text; // 同步状态
                HistoryManager._saveSearchHistory(item.text);

                // 小白：点搜索建议/历史后，直接按“回车搜索”的效果执行，
                // 但只收起下拉列表，不关闭整个历史记录主界面。
                if (typeof updateClearButtonState === 'function') {
                    updateClearButtonState(item.text);
                }

                HistoryManager._performSearch(item.text, allHistory, onSearch);
                container.classList.remove('visible');
                input.focus();
                if (typeof input.setSelectionRange === 'function') {
                    const textLength = item.text.length;
                    input.setSelectionRange(textLength, textLength);
                }
            });
            HistoryManager.eventCleanups.push(clickCleanup);
            container.appendChild(div);
        });

        container.classList.add('visible');
    }

    /**
     * 渲染搜索结果页面
     */
    static _renderSearchResults(popup, allHistory) {
        const contentContainer = popup.querySelector('.popup_tab_contents');
        const tabsContainer = popup.querySelector('.popup_tabs_container');
        const searchResultsWrapper = popup.querySelector('.search_results_wrapper');
        // 只选择主容器下的直接子级选项卡内容 (小白：只抓取那些原本就属于选项卡的内容)
        const tabContents = popup.querySelectorAll('.popup_tab_contents > .popup_tab_content');

        if (!HistoryManager.isSearching) {
            // 退出搜索模式 (小白：把正常的选项卡显示回来)
            tabsContainer.style.display = 'block';
            if (searchResultsWrapper) {
                searchResultsWrapper.style.display = 'none';
                searchResultsWrapper.innerHTML = '';
            }
            
            // 显示之前激活的选项卡内容
            const activeTab = popup.querySelector('.popup_tab.active');
            if (activeTab) {
                // 找到对应的 content 并显示
                const activeIndex = Array.from(popup.querySelectorAll('.popup_tab')).indexOf(activeTab);
                if (tabContents[activeIndex]) {
                    tabContents.forEach(c => c.classList.remove('active'));
                    tabContents[activeIndex].classList.add('active');
                }
            }
            return;
        }

        // 进入搜索模式 (小白：隐藏选项卡，显示搜索结果)
        tabsContainer.style.display = 'none';
        tabContents.forEach(c => c.classList.remove('active'));
        
        if (searchResultsWrapper) {
            searchResultsWrapper.style.display = 'block';
            searchResultsWrapper.innerHTML = '';

            const list = document.createElement('div');
            list.className = 'popup_tab_content active';

            const start = (HistoryManager.currentPage - 1) * HistoryManager.pageSize;
            const end = start + HistoryManager.pageSize;
            const pageItems = HistoryManager.filteredHistory.slice(start, end);

            if (pageItems.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'popup_empty';
                empty.textContent = '未找到匹配的历史记录';
                list.appendChild(empty);
            } else {
                pageItems.forEach(item => {
                    const itemEl = HistoryManager._createHistoryItemElement(item, allHistory, popup, allHistory, HistoryManager.currentNodeId);
                    list.appendChild(itemEl);
                });
            }

            searchResultsWrapper.appendChild(list);

            // 分页控制
            if (HistoryManager.filteredHistory.length > HistoryManager.pageSize) {
                const totalPages = Math.ceil(HistoryManager.filteredHistory.length / HistoryManager.pageSize);
                const pagination = document.createElement('div');
                pagination.className = 'search_pagination';

                const prevBtn = document.createElement('button');
                prevBtn.className = 'pagination_btn';
                prevBtn.textContent = '上一页';
                prevBtn.disabled = HistoryManager.currentPage === 1;

                const nextBtn = document.createElement('button');
                nextBtn.className = 'pagination_btn';
                nextBtn.textContent = '下一页';
                nextBtn.disabled = HistoryManager.currentPage === totalPages;

                const pageInfo = document.createElement('span');
                pageInfo.textContent = `${HistoryManager.currentPage} / ${totalPages}`;

                const prevCleanup = EventManager.addDOMListener(prevBtn, 'click', () => {
                    HistoryManager.currentPage--;
                    HistoryManager._renderSearchResults(popup, allHistory);
                });
                const nextCleanup = EventManager.addDOMListener(nextBtn, 'click', () => {
                    HistoryManager.currentPage++;
                    HistoryManager._renderSearchResults(popup, allHistory);
                });

                HistoryManager.eventCleanups.push(prevCleanup, nextCleanup);

                pagination.appendChild(prevBtn);
                pagination.appendChild(pageInfo);
                pagination.appendChild(nextBtn);
                searchResultsWrapper.appendChild(pagination);
            }
        }
    }

    /**
     * 【收藏管理专用】渲染收藏管理标签页的内容
     * 解决：之前"收藏 ID 有 49 条但页面只显示 6 条"的核心问题
     * 原理：
     *   1. 打开时先强制从后端同步全量历史记录，保证前端缓存是完整的
     *   2. 遍历每一个收藏 ID，能匹配到历史记录内容 → 正常渲染
     *   3. 匹配不到内容的 ID（历史记录被删了/还没同步到前端）→ 显示"原始记录已清理"的占位卡，绝不吞掉
     */
    static async _renderFavoritesTabContent(favoriteTabContent, popup, currentNodeId) {
        try {
            favoriteTabContent.innerHTML = '';

            // ---------- 第 1 步：强制同步后端全量历史记录（解决"盒子 B 不完整"导致收藏显示不全） ----------
            try {
                logger.log('[收藏功能] 🛒 打开收藏管理：正在从后端同步全量历史记录（确保收藏对应的原始内容不丢失）...');
                const syncedOk = await HistoryCacheService.syncWithServer();
                if (syncedOk) {
                    logger.log('[收藏功能] ✅ 打开收藏管理：后端历史记录同步完成');
                } else {
                    logger.warn('[收藏功能] ⚠️ 打开收藏管理：后端同步未完全成功，继续使用现有缓存');
                }
            } catch (syncErr) {
                logger.warn('[收藏功能] ⚠️ 打开收藏管理：同步历史记录时出错，继续使用现有缓存:', syncErr);
            }

            // ---------- 第 2 步：准备数据 ----------
            const allHistory = HistoryCacheService.getHistoryList({ limit: 9999999 }); // 不限制数量，要获取所有
            // 用 Map 存"itemId → 历史记录"，这样 O(1) 查，不用每次 filter
            const idToItemMap = new Map();
            // 【修复用】额外建一个"节点ID|输入ID|内容哈希 → 记录"的兜底 Map
            // 原因：缓存系统的去重逻辑会更新相同内容记录的时间戳，导致原收藏ID（含旧时间戳）匹配不上
            const contentMatchMap = new Map();
            allHistory.forEach(hItem => {
                const hid = HistoryManager.getItemId(hItem);
                idToItemMap.set(hid, hItem);
                // 生成兜底匹配key：节点 + 输入框 + 内容（忽略首尾空白）
                try {
                    const contentKey = `${String(hItem.node_id)}|${String(hItem.input_id)}|${(hItem.content || '').trim()}`;
                    if (!contentMatchMap.has(contentKey)) {
                        contentMatchMap.set(contentKey, hItem);
                    }
                } catch (e) { /* 忽略异常条目 */ }
            });
            const allFavoriteIds = [...HistoryManager.favorites];

            // ---------- 第 3 步：分类显示 ----------
            if (allFavoriteIds.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'popup_empty';
                empty.textContent = '暂无收藏记录';
                favoriteTabContent.appendChild(empty);
                return;
            }

            let renderedCount = 0;
            let fixedByContentCount = 0; // 记录通过内容兜底匹配找回的条数
            let missingCount = 0;

            // 按照时间倒序排收藏 ID（最新收藏的在最上面）
            const sortedFavoriteIds = [...allFavoriteIds].sort((idA, idB) => {
                // 从 ID 里解析出时间戳（格式：节点ID|输入ID|时间戳）
                const tsA = Number(idA.split('|').pop() || 0);
                const tsB = Number(idB.split('|').pop() || 0);
                return tsB - tsA;
            });

            sortedFavoriteIds.forEach(favId => {
                let matchedItem = idToItemMap.get(favId);
                // ----【核心修复】如果用带时间戳的精确 ID 匹配不到，尝试用"节点+输入框+内容"兜底匹配----
                if (!matchedItem) {
                    const favParts = String(favId).split('|');
                    if (favParts.length >= 2) {
                        const favNodeId = favParts[0];
                        const favInputId = favParts[1];
                        // 遍历兜底Map，找同一节点、同一输入框下的记录（因为内容可能一样，只是时间戳被缓存系统改了）
                        for (const [contentKey, hItem] of contentMatchMap.entries()) {
                            const ckParts = contentKey.split('|');
                            // 节点ID 和 输入框ID 都对上，就认为是同一条内容被更新了时间戳
                            if (ckParts[0] === favNodeId && ckParts[1] === favInputId) {
                                // 找到一个候选，我们进一步做模糊判断：优先选时间戳最新的
                                if (!matchedItem || (hItem.timestamp || 0) > (matchedItem.timestamp || 0)) {
                                    matchedItem = hItem;
                                }
                            }
                        }
                        if (matchedItem) {
                            fixedByContentCount++;
                            logger.log(`[收藏功能] 🔧 兜底匹配找回：收藏ID=${favId} → 实际记录ID=${HistoryManager.getItemId(matchedItem)}（节点+输入框匹配）`);
                            // 【顺便把收藏ID也更新成最新的，避免下次刷新还走兜底】
                            HistoryManager.favorites.delete(favId);
                            HistoryManager.favorites.add(HistoryManager.getItemId(matchedItem));
                            HistoryManager.FAVORITES_DIRTY = true;
                            // 异步防抖保存，不让保存操作阻塞渲染
                            setTimeout(() => HistoryManager.saveFavorites(true, true, true), 0);
                        }
                    }
                }
                // ----【修复结束】----

                if (matchedItem) {
                    // 正常能匹配到内容 → 正常渲染
                    const itemEl = HistoryManager._createHistoryItemElement(matchedItem, allHistory, popup, allHistory, currentNodeId);
                    favoriteTabContent.appendChild(itemEl);
                    renderedCount++;
                } else {
                    // 匹配不到内容（原始记录被删了 or 还没同步）→ 显示"占位卡"，绝不吞掉
                    missingCount++;
                    const placeholder = HistoryManager._createMissingFavoritePlaceholder(favId);
                    favoriteTabContent.appendChild(placeholder);
                }
            });

            if (fixedByContentCount > 0) {
                logger.log(`[收藏功能] ✨ 本次通过内容兜底匹配共找回 ${fixedByContentCount} 条"丢失"的收藏`);
            }

            logger.log(`[收藏功能] ✅ 收藏管理渲染完成：正常显示 ${renderedCount} 条，原始记录缺失 ${missingCount} 条`);
        } catch (e) {
            logger.error('[收藏功能] ❌ 收藏管理渲染失败:', e);
            // 出错兜底：显示错误提示
            favoriteTabContent.innerHTML = '';
            const errTip = document.createElement('div');
            errTip.className = 'popup_empty';
            errTip.style.color = '#e74c3c';
            errTip.textContent = '收藏管理加载失败，请刷新浏览器重试';
            favoriteTabContent.appendChild(errTip);
        }
    }

    /**
     * 【收藏管理专用】原始记录丢失时显示的占位卡
     * 严格复用正常历史记录项的 DOM 结构（popup_list_item / history_meta / history_content / history_delete_btn）
     * 保证视觉风格、垂直居中、布局完全一致，不会出现按钮被挤压变形等问题
     */
    static _createMissingFavoritePlaceholder(favId) {
        // 解析 ID（节点ID|输入ID|时间戳）
        const parts = String(favId).split('|');
        const nodeId = parts[0] || '?';
        const inputId = parts[1] || '?';
        const ts = Number(parts[2]) || Date.now();
        const timeLabel = new Date(ts).toLocaleString();

        // ============ 外层：完全和正常卡片一致 ============
        const itemDiv = document.createElement('div');
        itemDiv.className = 'popup_list_item missing_favorite';
        // 阻止整行点击（因为没有真实内容，点了也没意义）
        itemDiv.style.cursor = 'default';
        // 用 title 显示完整提示（鼠标悬停能看到）
        itemDiv.title = `该收藏对应的原始历史记录已清理或未同步到前端（ID: ${favId}），点右上角按钮可移除这条空收藏`;

        // ============ Meta 信息（和正常 history_meta 完全一致的结构） ============
        const metaDiv = document.createElement('div');
        metaDiv.className = 'history_meta';

        // 【⚠️ 记录丢失 标签】
        const warnTag = document.createElement('span');
        warnTag.className = 'lost-tag';
        warnTag.textContent = '⚠️ 记录丢失';
        metaDiv.appendChild(warnTag);

        // 节点 ID（小白：收藏 ID 里的节点段可能是 -1/undefined 这类脏值，取不到真实序号就别显示这个标签）
        if (/^\d+$/.test(nodeId)) {
            const nodeTag = document.createElement('span');
            nodeTag.className = 'node_id';
            nodeTag.textContent = `节点 ${nodeId}`;
            metaDiv.appendChild(nodeTag);
        }

        // 输入 ID
        const inputTag = document.createElement('span');
        inputTag.className = 'input_id';
        inputTag.textContent = inputId;
        metaDiv.appendChild(inputTag);

        // ============ 内容区（和正常 history_content 完全一致的 class） ============
        const contentDiv = document.createElement('div');
        contentDiv.className = 'history_content missing_content';
        contentDiv.textContent = `原始记录已清理（收藏于 ${timeLabel}）—— 刷新页面试试看，或点右上角 ❌ 移除这条空收藏`;

        // ============ 删除按钮（复用正常 .history_delete_btn 的结构和样式） ============
        const deleteBtn = document.createElement('div');
        deleteBtn.className = 'history_delete_btn';
        deleteBtn.title = '移除这条空收藏（不影响其他收藏）';
        deleteBtn.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" height="24px" viewBox="0 0 24 24" width="24px" fill="currentColor">
                <path d="M0 0h24v24H0V0z" fill="none"/>
                <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12 19 6.41z"/>
            </svg>
        `;

        // 点击删除：移除收藏 ID + 动画隐藏
        const cleanup = EventManager.addDOMListener(deleteBtn, 'click', (e) => {
            e.stopPropagation();
            e.preventDefault();

            HistoryManager.favorites.delete(favId);
            HistoryManager.FAVORITES_DIRTY = true;
            HistoryManager.saveFavorites(false, true, true); // 防抖保存

            // 复用已有 removing 动画（和删除正常历史记录的动画一致）
            itemDiv.classList.add('removing');
            const onEnd = () => {
                itemDiv.removeEventListener('transitionend', onEnd);
                if (itemDiv.parentNode) itemDiv.remove();
            };
            itemDiv.addEventListener('transitionend', onEnd);
            // 兜底：300ms 后一定移除
            setTimeout(() => {
                if (itemDiv.parentNode) itemDiv.remove();
            }, 320);
        });
        HistoryManager.eventCleanups.push(cleanup);

        // ============ 组合 DOM（顺序和正常卡片完全一致） ============
        itemDiv.appendChild(metaDiv);
        itemDiv.appendChild(contentDiv);
        itemDiv.appendChild(deleteBtn);

        return itemDiv;
    }

    /**
     * 创建单个历史记录项 element (小白：抽离出来方便在搜索结果和普通列表中重复使用)
     */
    static _createHistoryItemElement(item, allHistory, popup, historyList, nodeId) {
        const itemDiv = document.createElement('div');
        itemDiv.className = 'popup_list_item';
        
        // 如果是当前节点的记录，加上特殊标识 (小白：让你知道哪条是属于现在的节点的)
        if (item.node_id === HistoryManager.currentNodeId) {
            itemDiv.classList.add('current_node');
        }

        // 生成唯一ID
        const itemId = HistoryManager.getItemId(item);
        const isFavorite = HistoryManager.isFavorite(itemId);

        const metaDiv = document.createElement('div');
        metaDiv.className = 'history_meta';

        // 在搜索结果中，或者不是当前节点时，显示节点ID (小白：帮你分辨这是哪个节点产生的历史)
        if (HistoryManager.isSearching || item.node_id !== HistoryManager.currentNodeId) {
            // 老记录里 node_id 可能是 -1/undefined 这类脏值，直接拼会显示成“节点 undefined”，
            // 用 /\d+/ 又会把 "-1" 抠成 "1" 冒充真实节点 1；只认纯数字 id，取不到就不显示这个标签
            if (/^\d+$/.test(String(item.node_id))) {
                const nodeIdSpan = document.createElement('span');
                nodeIdSpan.className = 'node_id';
                nodeIdSpan.textContent = `节点 ${item.node_id}`;
                metaDiv.appendChild(nodeIdSpan);
            }
        }

        const inputIdSpan = document.createElement('span');
        inputIdSpan.className = 'input_id';
        inputIdSpan.textContent = item.input_id;
        metaDiv.appendChild(inputIdSpan);

        if (item.operation_type) {
            const operationSpan = document.createElement('span');
            switch (item.operation_type) {
                case 'translate':
                    operationSpan.className = 'history_operation translated';
                    operationSpan.textContent = '翻译';
                    break;
                case 'expand':
                    operationSpan.className = 'history_operation expanded';
                    operationSpan.textContent = '提示词优化';
                    break;
                case 'caption':
                    operationSpan.className = 'history_operation caption';
                    operationSpan.textContent = '提示词反推';
                    break;
            }
            if (operationSpan.textContent) metaDiv.appendChild(operationSpan);
        }

        // 收藏标签
        if (isFavorite) {
            const favoriteSpan = document.createElement('span');
            favoriteSpan.className = 'favorite-tag';
            favoriteSpan.textContent = '★ 已收藏';
            metaDiv.appendChild(favoriteSpan);
        }

        const contentDiv = document.createElement('div');
        contentDiv.className = 'history_content';
        const displayContent = HistoryManager._formatHistoryContent(item.content, item.operation_type);
        contentDiv.textContent = displayContent;

        // 创建按钮容器
        const actionsContainer = document.createElement('div');
        actionsContainer.className = 'history_actions';

        // 收藏按钮
        const favoriteBtn = document.createElement('div');
        favoriteBtn.className = 'history_favorite_btn';
        if (isFavorite) {
            favoriteBtn.classList.add('favorited');
        }
        favoriteBtn.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" height="20px" viewBox="0 0 24 24" width="20px" fill="currentColor">
                <path d="M0 0h24v24H0V0z" fill="none"/>
                <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/>
            </svg>
        `;
        favoriteBtn.title = isFavorite ? '取消收藏' : '收藏';

        // 编辑按钮
        const editBtn = document.createElement('div');
        editBtn.className = 'history_edit_btn';
        editBtn.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" height="20px" viewBox="0 0 24 24" width="20px" fill="currentColor">
                <path d="M0 0h24v24H0V0z" fill="none"/>
                <path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/>
            </svg>
        `;
        editBtn.title = '编辑';

        // 删除按钮
        const deleteBtn = document.createElement('div');
        deleteBtn.className = 'history_delete_btn';
        deleteBtn.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" height="24px" viewBox="0 0 24 24" width="24px" fill="currentColor">
                <path d="M0 0h24v24H0V0z" fill="none"/>
                <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12 19 6.41z"/>
            </svg>
        `;
        deleteBtn.title = '删除此条记录';

        actionsContainer.appendChild(favoriteBtn);
        actionsContainer.appendChild(editBtn);

        itemDiv.appendChild(metaDiv);
        itemDiv.appendChild(contentDiv);
        itemDiv.appendChild(actionsContainer);
        itemDiv.appendChild(deleteBtn);

        // 点击记录应用到输入框
        const itemCleanup = EventManager.addDOMListener(itemDiv, 'click', (e) => {
            if (e.target.closest('.history_delete_btn') || e.target.closest('.history_favorite_btn') || 
                e.target.closest('.history_edit_btn') || e.target.closest('.pa-confirm-popup')) return;

            e.preventDefault();
            e.stopPropagation();
            HistoryManager._hideTooltip();

            const success = UIToolkit.writeToInput(item.content, HistoryManager.currentNodeId, HistoryManager.currentInputId, {
                highlight: true,
                focus: true
            });

            if (success) {
                if (item.node_id !== HistoryManager.currentNodeId || item.input_id !== HistoryManager.currentInputId) {
                    HistoryCacheService.addHistoryAndUpdateUndoState(
                        HistoryManager.currentNodeId,
                        HistoryManager.currentInputId,
                        item.content,
                        'input'
                    );
                }
            // 成功后不再自动关闭弹窗，因为用户可能想继续操作其他历史记录
            // HistoryManager.hideHistoryPopup();
            }
        });

        // 收藏逻辑
        const favoriteCleanup = EventManager.addDOMListener(favoriteBtn, 'click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            
            const newFavoriteState = HistoryManager.toggleFavorite(itemId);
            favoriteBtn.classList.toggle('favorited', newFavoriteState);
            favoriteBtn.title = newFavoriteState ? '取消收藏' : '收藏';
            
            // 更新收藏标签显示
            let favoriteTag = metaDiv.querySelector('.favorite-tag');
            if (newFavoriteState && !favoriteTag) {
                // 添加收藏标签
                favoriteTag = document.createElement('span');
                favoriteTag.className = 'favorite-tag';
                favoriteTag.textContent = '★ 已收藏';
                metaDiv.appendChild(favoriteTag);
            } else if (!newFavoriteState && favoriteTag) {
                // 移除收藏标签
                favoriteTag.remove();
            }
            
            // 更新收藏管理标签页内容
            if (popup && historyList) {
                const favoriteTabContent = Array.from(popup.querySelectorAll('.popup_tab_content')).find(content => {
                    const parentTab = Array.from(popup.querySelectorAll('.popup_tab')).find(tab => 
                        tab.textContent === '收藏管理'
                    );
                    if (!parentTab) return false;
                    const allTabs = Array.from(popup.querySelectorAll('.popup_tab'));
                    const allContents = Array.from(popup.querySelectorAll('.popup_tab_content'));
                    const tabIndex = allTabs.indexOf(parentTab);
                    return allContents.indexOf(content) === tabIndex;
                });
                
                if (favoriteTabContent) {
                    // 点击收藏后立刻重新渲染（用新方法，会同步后端 + 显示占位卡兜底，不会吞 ID）
                    HistoryManager._renderFavoritesTabContent(favoriteTabContent, popup, nodeId);
                }
            }
        });

        // 编辑逻辑
        const editCleanup = EventManager.addDOMListener(editBtn, 'click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            
            // 创建编辑弹窗
            HistoryManager._createEditPopup(item, contentDiv, allHistory, popup, itemDiv);
        });

        // 删除逻辑 (小白：点击删除后弹出确认框)
        const deleteCleanup = EventManager.addDOMListener(deleteBtn, 'click', (e) => {
            e.stopPropagation();
            if (HistoryManager.deleteLock) return;

            // 使用标准化确认弹窗
            createConfirmPopup({
                target: deleteBtn,
                message: '确定删除此条记录?',
                confirmDanger: true,
                onConfirm: async () => {
                    if (HistoryManager.deleteLock) return;
                    HistoryManager.deleteLock = true;

                    try {
                        itemDiv.classList.add('deleting');

                        const success = await HistoryCacheService.deleteHistoryItem(
                            item.node_id,
                            item.input_id,
                            item.timestamp
                        );

                        if (success) {
                            itemDiv.classList.add('removing'); // 触发删除动画
                            setTimeout(() => {
                                const parent = itemDiv.parentNode;
                                itemDiv.remove();

                                // 如果父容器空了，显示暂无数据提示 (小白：删完了就告诉用户这里没东西了)
                                if (parent && parent.children.length === 0) {
                                    const empty = document.createElement('div');
                                    empty.className = 'popup_empty';
                                    empty.textContent = '暂无历史记录';
                                    parent.appendChild(empty);
                                }

                                // 如果在搜索结果中，从过滤后的列表中也移除
                                if (HistoryManager.isSearching) {
                                    HistoryManager.filteredHistory = HistoryManager.filteredHistory.filter(h =>
                                        !(h.node_id === item.node_id && h.input_id === item.input_id && h.timestamp === item.timestamp)
                                    );
                                    if (HistoryManager.filteredHistory.length % HistoryManager.pageSize === 0 && HistoryManager.currentPage > 1) {
                                        HistoryManager.currentPage--;
                                    }
                                    HistoryManager._renderSearchResults(popup, allHistory);
                                }
                            }, 300);
                        } else {
                            itemDiv.classList.remove('deleting');
                        }
                    } catch (err) {
                        logger.error('删除历史记录失败', err);
                        itemDiv.classList.remove('deleting');
                    } finally {
                        HistoryManager.deleteLock = false;
                    }
                }
            });
        });

        const mouseEnterCleanup = EventManager.addDOMListener(itemDiv, 'mouseenter', () => {
            HistoryManager._showTooltip(itemDiv, displayContent);
        });

        const mouseLeaveCleanup = EventManager.addDOMListener(itemDiv, 'mouseleave', () => {
            HistoryManager._hideTooltip();
        });

        HistoryManager.eventCleanups.push(itemCleanup, favoriteCleanup, editCleanup, deleteCleanup, mouseEnterCleanup, mouseLeaveCleanup);

        return itemDiv;
    }

    /**
     * 创建编辑弹窗
     */
    static _createEditPopup(item, contentDiv, allHistory, popup, itemDiv) {
        // 创建遮罩层
        const overlay = document.createElement('div');
        overlay.className = 'pa-edit-overlay';
        
        // 创建编辑弹窗容器
        const editPopup = document.createElement('div');
        editPopup.className = 'pa-edit-popup';
        
        // 创建标题
        const title = document.createElement('div');
        title.className = 'pa-edit-title';
        title.textContent = '编辑提示词';
        
        // 创建文本框
        const textarea = document.createElement('textarea');
        textarea.className = 'pa-edit-textarea';
        textarea.value = item.content;
        
        // 创建按钮容器
        const buttonContainer = document.createElement('div');
        buttonContainer.className = 'pa-edit-buttons';
        
        // 创建取消按钮
        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'pa-edit-btn pa-edit-cancel';
        cancelBtn.textContent = '取消';
        
        // 创建保存按钮
        const saveBtn = document.createElement('button');
        saveBtn.className = 'pa-edit-btn pa-edit-save';
        saveBtn.textContent = '保存';
        
        buttonContainer.appendChild(cancelBtn);
        buttonContainer.appendChild(saveBtn);
        
        // 组装弹窗
        editPopup.appendChild(title);
        editPopup.appendChild(textarea);
        editPopup.appendChild(buttonContainer);
        overlay.appendChild(editPopup);
        document.body.appendChild(overlay);
        
        // 自动聚焦到文本框
        textarea.focus();
        
        // 关闭弹窗的函数 - 确保完全移除
        const closePopup = () => {
            logger.debug(`EditPopup | closePopup | 尝试关闭弹窗`);
            if (overlay && overlay.parentNode) {
                logger.debug(`EditPopup | closePopup | 移除 overlay 元素`);
                overlay.remove();
            } else {
                logger.debug(`EditPopup | closePopup | overlay 或其父节点不存在`);
            }
        };
        
        // 取消按钮点击事件
        cancelBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation(); // 阻止事件冒泡
            logger.debug(`EditPopup | 取消按钮点击`);
            closePopup(); // 关闭弹窗
        });
        
        // 遮罩层点击事件（点击外部关闭）
        overlay.addEventListener('click', (e) => {
            logger.debug(`EditPopup | 遮罩层点击`);
            if (e.target === overlay) {
                closePopup();
            }
        });
        
        // 保存按钮点击事件
        saveBtn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            logger.debug(`EditPopup | 保存按钮点击`);
            const newContent = textarea.value.trim();
            
            if (newContent === item.content) {
                // 内容没有变化，直接关闭
                logger.debug(`EditPopup | 内容无变化，直接关闭`);
                closePopup();
                return;
            }
            
            try {
                // 保存编辑日志
                HistoryManager.addEditHistory(item, newContent);
                
                // 更新历史记录
                const success = HistoryCacheService.updateHistoryItem(
                    item.node_id,
                    item.input_id,
                    item.timestamp,
                    { content: newContent }
                );
                
                if (success) {
                    // 更新显示的内容
                    contentDiv.textContent = newContent;
                    item.content = newContent;
                    
                    // 先关闭弹窗
                    closePopup();
                    
                    // 弹窗关闭后再显示成功提示
                    if (itemDiv && itemDiv.parentNode) {
                        setTimeout(() => {
                            const tempTip = document.createElement('div');
                            tempTip.className = 'edit-success-tip';
                            tempTip.textContent = '✓ 保存成功';
                            tempTip.style.cssText = 'position:absolute;right:8px;top:50%;transform:translateY(-50%);background:rgba(76,175,80,0.9);color:white;padding:4px 12px;border-radius:4px;font-size:12px;animation:fadeInOut 2s ease forwards;z-index:100;';
                            itemDiv.appendChild(tempTip);
                            
                            setTimeout(() => {
                                if (tempTip.parentNode) tempTip.remove();
                            }, 2000);
                        }, 100);
                    }
                } else {
                    // 更新失败，显示错误
                    const errorTip = document.createElement('div');
                    errorTip.className = 'edit-error-tip';
                    errorTip.textContent = '✗ 保存失败';
                    errorTip.style.cssText = 'position:absolute;left:50%;transform:translateX(-50%);bottom:70px;background:rgba(244,67,54,0.9);color:white;padding:6px 16px;border-radius:6px;font-size:13px;white-space:nowrap;';
                    editPopup.appendChild(errorTip);
                    setTimeout(() => {
                        if (errorTip.parentNode) errorTip.remove();
                    }, 2000);
                }
            } catch (error) {
                logger.error('编辑历史记录失败', error);
                // 显示错误提示
                const errorTip = document.createElement('div');
                errorTip.className = 'edit-error-tip';
                errorTip.textContent = '✗ 保存失败';
                errorTip.style.cssText = 'position:absolute;left:50%;transform:translateX(-50%);bottom:70px;background:rgba(244,67,54,0.9);color:white;padding:6px 16px;border-radius:6px;font-size:13px;white-space:nowrap;';
                editPopup.appendChild(errorTip);
                setTimeout(() => {
                    if (errorTip.parentNode) errorTip.remove();
                }, 2000);
            }
        });
        
        // ESC键关闭弹窗
        const escHandler = (e) => {
            if (e.key === 'Escape') {
                closePopup();
                document.removeEventListener('keydown', escHandler);
            }
        };
        document.addEventListener('keydown', escHandler);
    }

    /**
     * 格式化历史内容，进行适当的截断和处理
     */
    static _formatHistoryContent(content, operationType) {
        // 不再添加操作类型前缀，直接返回内容
        return content;
    }

    /**
     * 创建并显示tooltip
     */
    static _showTooltip(target, text) {
        // 移除已存在的tooltip
        HistoryManager._hideTooltip();

        // 创建tooltip元素
        const tooltip = document.createElement('div');
        tooltip.className = 'tag_tooltip';
        tooltip.textContent = text;
        document.body.appendChild(tooltip);

        // 获取目标元素的位置和尺寸
        const rect = target.getBoundingClientRect();

        // 计算tooltip位置
        const tooltipRect = tooltip.getBoundingClientRect();
        const tooltipGap = 8;
        const viewportMargin = 8;
        let left = rect.left + (rect.width - tooltipRect.width) / 2;
        let top = rect.top - tooltipRect.height - tooltipGap;

        // 小白：如果顶部空间不够，就把完整内容放到文字下方显示，避免上面被裁掉。
        if (top < viewportMargin) {
            top = rect.bottom + tooltipGap;
        }

        // 如果放到下方后又超出底部，就回退到尽量贴着底边显示。
        if (top + tooltipRect.height > window.innerHeight - viewportMargin) {
            top = Math.max(viewportMargin, window.innerHeight - tooltipRect.height - viewportMargin);
        }

        // 水平方向也做边界保护，避免 tooltip 跑出屏幕。
        if (left < viewportMargin) {
            left = viewportMargin;
        } else if (left + tooltipRect.width > window.innerWidth - viewportMargin) {
            left = window.innerWidth - tooltipRect.width - viewportMargin;
        }

        // 设置tooltip位置
        tooltip.style.left = `${left}px`;
        tooltip.style.top = `${top}px`;

        // 保存当前tooltip引用
        HistoryManager.activeTooltip = tooltip;
    }

    /**
     * 隐藏tooltip
     */
    static _hideTooltip() {
        if (HistoryManager.activeTooltip) {
            HistoryManager.activeTooltip.remove();
            HistoryManager.activeTooltip = null;
        }
    }

    /**
     * 创建历史记录弹窗 (小白：这是构建整个历史记录窗口的核心逻辑)
     */
    static _createHistoryPopup({ historyList, nodeId }) {
        // 重置搜索状态
        HistoryManager.searchQuery = '';
        HistoryManager.isSearching = false;
        HistoryManager.currentPage = 1;

        const popup = document.createElement('div');
        popup.className = 'popup_container prompt-assistant-history-popup';

        // 创建标题栏
        const titleBar = document.createElement('div');
        titleBar.className = 'popup_title_bar';

        const title = document.createElement('div');
        title.className = 'popup_title';
        title.style.display = 'flex';
        title.style.alignItems = 'center';

        // 添加图标
        const iconContainer = ResourceManager.getIcon('icon-history.svg');
        if (iconContainer) {
            iconContainer.style.width = '18px';
            iconContainer.style.height = '18px';
            iconContainer.style.color = '#ffffff';
            iconContainer.style.opacity = '1';
            iconContainer.style.marginRight = '8px';
            title.appendChild(iconContainer);
        }

        title.appendChild(document.createTextNode('历史记录'));

        // 插入搜索栏
        const searchBar = HistoryManager._createSearchBar(historyList, () => {
            HistoryManager._renderSearchResults(popup, historyList);
        });
        title.appendChild(searchBar);

        const actions = document.createElement('div');
        actions.className = 'popup_actions';

        // 创建清除当前按钮
        const clearCurrentBtn = document.createElement('button');
        clearCurrentBtn.className = 'popup_action_btn';
        clearCurrentBtn.textContent = '清除当前';

        // 创建恢复备份按钮 (小白：当你不小心把历史弄丢了，可以用这个找回来)
        const restoreBtn = document.createElement('button');
        restoreBtn.className = 'popup_action_btn restore_btn';
        restoreBtn.textContent = '恢复备份';
        restoreBtn.title = '可选择最近的历史记录备份进行恢复';

        const restoreCleanup = EventManager.addDOMListener(restoreBtn, 'click', async (e) => {
            e.preventDefault();
            e.stopPropagation();

            const oldText = restoreBtn.textContent;
            restoreBtn.textContent = '获取中...';
            restoreBtn.disabled = true;

            let availableBackups = [];
            try {
                const response = await APIService.getHistoryBackups();
                if (response && response.success) {
                    availableBackups = response.backups || [];
                }
            } catch (err) {
                logger.error("获取备份列表失败:", err);
            }

            restoreBtn.textContent = oldText;
            restoreBtn.disabled = false;

            if (!availableBackups.length) {
                UIToolkit.showStatusTip(restoreBtn, 'error', '未找到可恢复的备份');
                return;
            }

            const formatBackupTime = (timestamp) => new Date(timestamp).toLocaleString();

            const backupOptions = availableBackups.map((item, index) => ({
                id: item.id,
                title: `备份 ${index + 1}`,
                sourceLabel: '服务器自动备份',
                timeLabel: formatBackupTime(item.timestamp),
                label: `备份 ${index + 1} | ${formatBackupTime(item.timestamp)} | ${item.count} 条`,
                count: item.count
            }));

            createConfirmPopup({
                target: restoreBtn,
                message: '请选择要恢复的备份版本。恢复后会覆盖当前记录。',
                icon: 'pi-undo',
                iconColor: 'var(--p-orange-500)',
                confirmLabel: '恢复',
                cancelLabel: '取消',
                renderFormContent: (formContainer) => {
                    const updateBackupPreview = (backupId) => {
                        const currentBackup = backupOptions.find(item => item.id === backupId) || backupOptions[0];
                        const previewPanel = formContainer.querySelector('.history-backup-preview');
                        if (!previewPanel || !currentBackup) return;

                        previewPanel.innerHTML = `
                            <div class="history-backup-preview-title">${currentBackup.title}</div>
                            <div class="history-backup-preview-line">时间：${currentBackup.timeLabel}</div>
                            <div class="history-backup-preview-line">记录数：${currentBackup.count} 条</div>
                        `;
                    };

                    const backupSelectGroup = createSelectGroup(
                        '备份版本',
                        backupOptions.map(item => ({
                            value: item.id,
                            text: item.label
                        })),
                        backupOptions[0]?.id,
                        { showLabel: true }
                    );
                    backupSelectGroup.group.classList.add('history-backup-select-group');
                    backupSelectGroup.select.dataset.fieldName = 'backupVersion';
                    formContainer.appendChild(backupSelectGroup.group);

                    const backupPreview = document.createElement('div');
                    backupPreview.className = 'history-backup-preview';
                    formContainer.appendChild(backupPreview);

                    updateBackupPreview(backupOptions[0]?.id);
                    backupSelectGroup.select.addEventListener('change', (e) => {
                        updateBackupPreview(e.target.value);
                    });
                },
                onConfirm: async (formContainer) => {
                    const selectedBackupId = formContainer?.querySelector('select[data-field-name="backupVersion"]')?.value;
                    if (!selectedBackupId) return;

                    const response = await APIService.restoreHistoryBackup(selectedBackupId);
                    if (response && response.success) {
                        UIToolkit.showStatusTip(restoreBtn, 'success', '恢复成功');
                        
                        // 重新加载数据并刷新界面
                        await HistoryCacheService.syncWithServer();
                        const historyList = HistoryCacheService.getHistoryList({
                            nodeId: HistoryManager.currentNodeId,
                            limit: 200,
                            workflowId: app.graph?._workflow_id
                        });

                        // 重新渲染整个弹窗内容
                        if (HistoryManager.popupInstance) {
                            const activeTabContent = HistoryManager.popupInstance.querySelector('.popup_tab_content.active');
                            if (activeTabContent) {
                                const { nodeGroups } = HistoryManager._groupAndSortHistoryByNode(historyList, HistoryManager.currentNodeId);
                                const currentNodeItems = nodeGroups[HistoryManager.currentNodeId] || [];
                                
                                activeTabContent.innerHTML = '';
                                if (currentNodeItems.length > 0) {
                                    currentNodeItems.forEach(item => {
                                        const itemEl = HistoryManager._createHistoryItemElement(item, historyList, HistoryManager.popupInstance, historyList, HistoryManager.currentNodeId);
                                        activeTabContent.appendChild(itemEl);
                                    });
                                } else {
                                    const empty = document.createElement('div');
                                    empty.className = 'popup_empty';
                                    empty.textContent = '暂无历史记录';
                                    activeTabContent.appendChild(empty);
                                }
                            }
                        }
                    } else {
                        UIToolkit.showStatusTip(restoreBtn, 'error', response?.error || '恢复失败');
                    }
                }
            });
        });
        HistoryManager.eventCleanups.push(restoreCleanup);

        const clearCurrentCleanup = EventManager.addDOMListener(clearCurrentBtn, 'click', async (e) => {
            e.preventDefault();
            e.stopPropagation();

            // 防止重复点击 (小白：加载中就不让再点了)
            if (clearCurrentBtn.classList.contains('loading')) return;

            // 使用标准化确认弹窗
            createConfirmPopup({
                target: clearCurrentBtn,
                message: '确定清除当前节点所有历史?',
                confirmDanger: true,
                onConfirm: async () => {
                    const originalText = clearCurrentBtn.textContent;
                    try {
                        // 添加加载状态 (小白：给按钮换个文字，提示用户正在处理)
                        clearCurrentBtn.classList.add('loading');
                        clearCurrentBtn.textContent = '清除中...';

                        // 获取当前输入框内容，清除后重新保存当前内容 (小白：防止清除后输入框的内容也丢了)
                        const inputEl = window.PromptAssistantInputWidgetMap?.[`${nodeId}_${HistoryManager.currentInputId}`]?.inputEl;
                        const currentContent = inputEl?.value || '';

                        // 清除当前节点的历史
                        const success = await HistoryCacheService.clearNodeHistory(nodeId);

                        if (success) {
                            // 如果输入框有内容，重新添加到历史记录
                            if (currentContent.trim()) {
                                HistoryCacheService.addHistoryAndUpdateUndoState(
                                    nodeId,
                                    HistoryManager.currentInputId,
                                    currentContent,
                                    'input'
                                );
                            }

                            // 更新撤销/重做按钮状态
                            if (window.PromptAssistantInputWidgetMap?.[`${nodeId}_${HistoryManager.currentInputId}`]?.widget) {
                                const widget = window.PromptAssistantInputWidgetMap[`${nodeId}_${HistoryManager.currentInputId}`].widget;
                                UIToolkit.updateUndoRedoButtonState(widget, HistoryCacheService);
                            }

                            // 成功后不再自动关闭弹窗 (小白：按要求删掉了 hideHistoryPopup)
                            clearCurrentBtn.classList.remove('loading');
                            clearCurrentBtn.textContent = originalText;
                            UIToolkit.showStatusTip(clearCurrentBtn, 'success', '清除成功');

                            // 刷新当前显示的内容 (小白：不关窗口的话，得把列表清空一下)
                            const activeTabContent = popup.querySelector('.popup_tab_content.active');
                            if (activeTabContent) {
                                activeTabContent.innerHTML = '';
                                
                                // 重新获取历史，因为刚才可能把当前输入框内容又存进去了
                                const historyList = HistoryCacheService.getHistoryList({
                                    nodeId: nodeId,
                                    limit: 200,
                                    workflowId: app.graph?._workflow_id
                                });
                                
                                // 只显示当前节点的
                                const currentNodeItems = historyList.filter(item => item.node_id === nodeId);
                                if (currentNodeItems.length > 0) {
                                    currentNodeItems.forEach(item => {
                                        const itemEl = HistoryManager._createHistoryItemElement(item, historyList, popup, historyList, nodeId);
                                        activeTabContent.appendChild(itemEl);
                                    });
                                } else {
                                    const empty = document.createElement('div');
                                    empty.className = 'popup_empty';
                                    empty.textContent = '暂无历史记录';
                                    activeTabContent.appendChild(empty);
                                }
                            }
                        } else {
                            // 失败了就恢复按钮，并弹个提示
                            clearCurrentBtn.classList.remove('loading');
                            clearCurrentBtn.textContent = originalText;
                            UIToolkit.showStatusTip(clearCurrentBtn, 'error', '清除失败，请重试');
                        }
                    } catch (error) {
                        logger.error(`历史记录 | 清除失败 | 错误:${error.message}`);
                        clearCurrentBtn.classList.remove('loading');
                        clearCurrentBtn.textContent = originalText;
                        UIToolkit.showStatusTip(clearCurrentBtn, 'error', '操作异常');
                    }
                }
            });
        });
        HistoryManager.eventCleanups.push(clearCurrentCleanup);

        // 清除所有按钮 (小白：清除所有节点的历史)
        const clearAllBtn = document.createElement('button');
        clearAllBtn.className = 'popup_action_btn danger';
        clearAllBtn.textContent = '清除所有';

        const clearAllCleanup = EventManager.addDOMListener(clearAllBtn, 'click', async (e) => {
            e.preventDefault();
            e.stopPropagation();

            if (clearAllBtn.classList.contains('loading')) return;

            // 使用标准化确认弹窗
            createConfirmPopup({
                target: clearAllBtn,
                message: '确定清除所有节点历史记录?',
                confirmDanger: true,
                onConfirm: async () => {
                    const originalText = clearAllBtn.textContent;
                    try {
                        clearAllBtn.classList.add('loading');
                        clearAllBtn.textContent = '清除中...';

                        const inputEl = window.PromptAssistantInputWidgetMap?.[`${nodeId}_${HistoryManager.currentInputId}`]?.inputEl;
                        const currentContent = inputEl?.value || '';

                        // 清除所有历史
                        const success = await HistoryCacheService.clearAllHistory();

                        if (success) {
                            if (currentContent.trim()) {
                                HistoryCacheService.addHistoryAndUpdateUndoState(
                                    nodeId,
                                    HistoryManager.currentInputId,
                                    currentContent,
                                    'input'
                                );
                            }

                            if (window.PromptAssistantInputWidgetMap?.[`${nodeId}_${HistoryManager.currentInputId}`]?.widget) {
                                const widget = window.PromptAssistantInputWidgetMap[`${nodeId}_${HistoryManager.currentInputId}`].widget;
                                UIToolkit.updateUndoRedoButtonState(widget, HistoryCacheService);
                            }

                            // 成功后不再自动关闭弹窗 (小白：按要求删掉了 hideHistoryPopup)
                            clearAllBtn.classList.remove('loading');
                            clearAllBtn.textContent = originalText;
                            UIToolkit.showStatusTip(clearAllBtn, 'success', '清除成功');

                            // 刷新所有标签页的内容 (小白：所有节点的历史都空了)
                            const allTabContents = popup.querySelectorAll('.popup_tab_content');
                            allTabContents.forEach(tabContent => {
                                tabContent.innerHTML = '';
                                const empty = document.createElement('div');
                                empty.className = 'popup_empty';
                                empty.textContent = '暂无历史记录';
                                tabContent.appendChild(empty);
                            });

                            // 如果当前节点有内容被重新添加了，需要把它显示出来
                            if (currentContent.trim()) {
                                const activeTabContent = popup.querySelector('.popup_tab_content.active');
                                if (activeTabContent) {
                                    activeTabContent.innerHTML = '';
                                    const historyList = HistoryCacheService.getHistoryList({
                                        nodeId: nodeId,
                                        limit: 200,
                                        workflowId: app.graph?._workflow_id
                                    });
                                    const currentNodeItems = historyList.filter(item => item.node_id === nodeId);
                                    currentNodeItems.forEach(item => {
                                        const itemEl = HistoryManager._createHistoryItemElement(item, historyList, popup, historyList, nodeId);
                                        activeTabContent.appendChild(itemEl);
                                    });
                                }
                            }
                        } else {
                            clearAllBtn.classList.remove('loading');
                            clearAllBtn.textContent = originalText;
                            UIToolkit.showStatusTip(clearAllBtn, 'error', '清除失败，请重试');
                        }
                    } catch (error) {
                        logger.error(`历史记录 | 清除失败 | 错误:${error.message}`);
                        clearAllBtn.classList.remove('loading');
                        clearAllBtn.textContent = originalText;
                        UIToolkit.showStatusTip(clearAllBtn, 'error', '操作异常');
                    }
                }
            });
        });
        HistoryManager.eventCleanups.push(clearAllCleanup);

        const closeBtn = document.createElement('button');
        closeBtn.className = 'popup_btn';
        UIToolkit.addIconToButton(closeBtn, 'pi-times', '关闭');

        const closeCleanup = EventManager.addDOMListener(closeBtn, 'click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            HistoryManager.hideHistoryPopup();
        });
        HistoryManager.eventCleanups.push(closeCleanup);

        actions.appendChild(clearCurrentBtn);
        actions.appendChild(clearAllBtn);
        actions.appendChild(restoreBtn);
        actions.appendChild(closeBtn);
        titleBar.appendChild(title);
        titleBar.appendChild(actions);

        // 将历史记录按节点分组并排序
        const { orderedNodeIds, nodeGroups } = HistoryManager._groupAndSortHistoryByNode(historyList, nodeId);

        // 创建tabs容器
        const tabsContainer = document.createElement('div');
        tabsContainer.className = 'popup_tabs_container';

        const tabsScroll = document.createElement('div');
        tabsScroll.className = 'popup_tabs_scroll';

        const tabs = document.createElement('div');
        tabs.className = 'popup_tabs';

        const leftIndicator = document.createElement('div');
        leftIndicator.className = 'tabs_scroll_indicator left';
        const leftIcon = ResourceManager.getIcon('icon-movedown.svg');
        if (leftIcon) {
            leftIcon.classList.add('rotate_left', 'scroll_indicator_icon');
            leftIndicator.appendChild(leftIcon);
        }
        leftIndicator.style.display = 'none';

        const rightIndicator = document.createElement('div');
        rightIndicator.className = 'tabs_scroll_indicator right';
        const rightIcon = ResourceManager.getIcon('icon-movedown.svg');
        if (rightIcon) {
            rightIcon.classList.add('rotate_right', 'scroll_indicator_icon');
            rightIndicator.appendChild(rightIcon);
        }
        rightIndicator.style.display = 'none';

        const leftScrollCleanup = EventManager.addDOMListener(leftIndicator, 'click', () => {
            tabsScroll.scrollBy({ left: -tabsScroll.clientWidth * 0.75, behavior: 'smooth' });
        });
        const rightScrollCleanup = EventManager.addDOMListener(rightIndicator, 'click', () => {
            tabsScroll.scrollBy({ left: tabsScroll.clientWidth * 0.75, behavior: 'smooth' });
        });
        HistoryManager.eventCleanups.push(leftScrollCleanup, rightScrollCleanup);

        const scrollCleanup = EventManager.addDOMListener(tabsScroll, 'scroll', () => {
            const canScroll = tabsScroll.scrollWidth > tabsScroll.clientWidth;
            if (!canScroll) {
                leftIndicator.style.display = 'none';
                rightIndicator.style.display = 'none';
                return;
            }
            leftIndicator.style.display = tabsScroll.scrollLeft > 0 ? 'flex' : 'none';
            rightIndicator.style.display = tabsScroll.scrollLeft < (tabsScroll.scrollWidth - tabsScroll.clientWidth - 2) ? 'flex' : 'none';
        });
        HistoryManager.eventCleanups.push(scrollCleanup);

        setTimeout(() => {
            if (tabsScroll.scrollWidth > tabsScroll.clientWidth) {
                rightIndicator.style.display = 'flex';
            }
        }, 100);

        const tabContentsContainer = document.createElement('div');
        tabContentsContainer.className = 'popup_tab_contents'; // 统一类名

        // 增加一个专用的搜索结果容器，初始隐藏 (小白：增加一个专门放搜索结果的小篮子)
        const searchResultsContainer = document.createElement('div');
        searchResultsContainer.className = 'search_results_wrapper'; // 换个名字避免冲突
        searchResultsContainer.style.display = 'none';
        tabContentsContainer.appendChild(searchResultsContainer);

        const tabContentPairs = [];
        let currentNodeTabIndex = -1;

        // 标签文字可能重复 (多个脏 id 都归到"其他节点"、多个节点标题相同)，
        // 重复标签在标签栏里看着像同一节点被建了两次，这里统一加序号去重
        const usedTabLabels = new Set();
        const uniqueLabel = (base) => {
            let label = base;
            let n = 2;
            while (usedTabLabels.has(label)) label = `${base} (${n++})`;
            usedTabLabels.add(label);
            return label;
        };

        orderedNodeIds.forEach((groupNodeId, index) => {
            const nodeItems = nodeGroups[groupNodeId];
            if (!nodeItems || nodeItems.length === 0) return;

            const tab = document.createElement('div');
            tab.className = 'popup_tab';
            if (groupNodeId === nodeId) {
                tab.textContent = uniqueLabel('当前节点');
                tab.classList.add('current_node', 'active');
                currentNodeTabIndex = tabContentPairs.length; // 记录当前节点标签页在 pairs 数组中的位置
            } else {
                // 只用 node_id 里的数字命名会撞名：脏 id "-1" 会被抠成“节点 1”，
                // 和真实节点 1 的标签页重复；"undefined" 则直接显示“节点 undefined”。
                // 只认纯数字 id；优先用画布上的真实节点标题，其他脏 id 统一归到“其他节点”
                const graphNode = app.canvas?.graph?.getNodeById?.(groupNodeId);
                const isRealNodeId = /^\d+$/.test(String(groupNodeId));
                tab.textContent = uniqueLabel(
                    graphNode?.title
                        || (isRealNodeId ? `节点 ${groupNodeId}` : '其他节点')
                );
            }

            const tabContent = document.createElement('div');
            tabContent.className = 'popup_tab_content';
            if (tab.classList.contains('active')) tabContent.classList.add('active');

            if (nodeItems.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'popup_empty';
                empty.textContent = '暂无历史记录';
                tabContent.appendChild(empty);
            } else {
                nodeItems.forEach((item) => {
                    const itemEl = HistoryManager._createHistoryItemElement(item, historyList, popup, historyList, nodeId);
                    tabContent.appendChild(itemEl);
                });
            }

            tabs.appendChild(tab);
            tabContentsContainer.appendChild(tabContent);
            tabContentPairs.push({ tab, content: tabContent });

            const tabCleanup = EventManager.addDOMListener(tab, 'click', () => {
                const currentActiveTab = tabs.querySelector('.popup_tab.active');
                if (currentActiveTab === tab) return;

                if (currentActiveTab) {
                    currentActiveTab.classList.add('exiting');
                    const animationEndHandler = () => {
                        currentActiveTab.classList.remove('active', 'exiting');
                        currentActiveTab.removeEventListener('transitionend', animationEndHandler);
                    };
                    currentActiveTab.addEventListener('transitionend', animationEndHandler);
                }

                tabContentPairs.forEach(pair => pair.content.classList.remove('active'));
                tab.classList.add('active');
                tabContent.classList.add('active');
                tab.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
            });
            HistoryManager.eventCleanups.push(tabCleanup);
        });

        // 添加收藏管理标签页
        const favoriteTab = document.createElement('div');
        favoriteTab.className = 'popup_tab';
        favoriteTab.textContent = uniqueLabel('收藏管理');
        
        const favoriteTabContent = document.createElement('div');
        favoriteTabContent.className = 'popup_tab_content';
        
        // 【优化后】首次渲染收藏管理（用新方法，自动同步后端 + 显示占位卡兜底，不会只显示 6 条）
        // 先显示一个「加载中」提示，等同步完成再替换成真实内容
        const loadingTip = document.createElement('div');
        loadingTip.className = 'popup_empty';
        loadingTip.textContent = '🔄 正在同步收藏数据，请稍候...';
        favoriteTabContent.appendChild(loadingTip);
        // 异步调用（不阻塞弹窗打开）
        HistoryManager._renderFavoritesTabContent(favoriteTabContent, popup, nodeId);
        
        // 确定插入位置：在当前节点标签页的右侧
        let insertIndex = currentNodeTabIndex !== -1 ? currentNodeTabIndex + 1 : 0;
        
        // 插入标签页到 tabs 中
        if (insertIndex < tabs.children.length) {
            tabs.insertBefore(favoriteTab, tabs.children[insertIndex]);
        } else {
            tabs.appendChild(favoriteTab);
        }
        
        // 插入内容到 tabContentsContainer 中
        if (insertIndex < tabContentsContainer.children.length) {
            // 跳过 searchResultsContainer
            let actualInsertIndex = insertIndex + 1;
            if (actualInsertIndex < tabContentsContainer.children.length) {
                tabContentsContainer.insertBefore(favoriteTabContent, tabContentsContainer.children[actualInsertIndex]);
            } else {
                tabContentsContainer.appendChild(favoriteTabContent);
            }
        } else {
            tabContentsContainer.appendChild(favoriteTabContent);
        }
        
        // 添加到 tabContentPairs 数组
        tabContentPairs.splice(insertIndex, 0, { tab: favoriteTab, content: favoriteTabContent });
        
        // 为收藏管理标签页添加点击事件
        const favoriteTabCleanup = EventManager.addDOMListener(favoriteTab, 'click', () => {
            const currentActiveTab = tabs.querySelector('.popup_tab.active');
            if (currentActiveTab === favoriteTab) return;
            
            if (currentActiveTab) {
                currentActiveTab.classList.add('exiting');
                const animationEndHandler = () => {
                    currentActiveTab.classList.remove('active', 'exiting');
                    currentActiveTab.removeEventListener('transitionend', animationEndHandler);
                };
                currentActiveTab.addEventListener('transitionend', animationEndHandler);
            }
            
            tabContentPairs.forEach(pair => pair.content.classList.remove('active'));
            favoriteTab.classList.add('active');
            favoriteTabContent.classList.add('active');
            favoriteTab.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });

            // 【关键修复】每次点「收藏管理」标签页，都强制重新同步+渲染（解决之前只显示部分收藏的问题）
            HistoryManager._renderFavoritesTabContent(favoriteTabContent, popup, nodeId);
        });
        HistoryManager.eventCleanups.push(favoriteTabCleanup);

        tabsScroll.appendChild(tabs);
        tabsContainer.appendChild(tabsScroll);
        tabsContainer.appendChild(leftIndicator);
        tabsContainer.appendChild(rightIndicator);

        popup.appendChild(titleBar);
        popup.appendChild(tabsContainer);
        popup.appendChild(tabContentsContainer);

        // 自动滚动到激活的 tab (小白：如果 tab 太多了，自动滚到当前节点那里)
        setTimeout(() => {
            const activeTab = tabs.querySelector('.popup_tab.active');
            if (activeTab) {
                activeTab.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
            }
        }, 150);

        return popup;
    }

    /**
     * 按节点分组并排序历史记录
     */
    static _groupAndSortHistoryByNode(historyList, currentNodeId) {
        // 按节点ID分组
        const groups = {};

        // 收集所有节点ID，用于后续排序
        const nodeIds = new Set();

        // 分组历史记录
        historyList.forEach(item => {
            const nodeId = item.node_id;
            if (!groups[nodeId]) {
                groups[nodeId] = [];
                nodeIds.add(nodeId);
            }
            groups[nodeId].push(item);
        });

        // 确保当前节点ID存在于节点列表中
        if (currentNodeId && !nodeIds.has(currentNodeId)) {
            nodeIds.add(currentNodeId);
            groups[currentNodeId] = [];
        }

        // 将节点ID转换为数组并排序
        // 排序规则：1. 当前节点最前 2. 其他节点按数字序号排序
        const sortedNodeIds = Array.from(nodeIds).sort((a, b) => {
            // 旧写法在 a/b 有一个是当前节点时直接返回 ±1，跳过数字比较，
            // 比较器对 a/b 不对称，排序结果不稳定，标签页顺序会每次都不一样
            const isCurrent = (id) => (id === currentNodeId ? 0 : 1);
            const currentDiff = isCurrent(a) - isCurrent(b);
            if (currentDiff !== 0) return currentDiff;

            // 只认纯数字 id；"-1"/"undefined" 这类脏 id 排到最后，不许冒充 1 号节点
            const getNodeNumber = (id) => {
                return /^\d+$/.test(String(id)) ? parseInt(id, 10) : Number.MAX_SAFE_INTEGER;
            };

            // 按数字大小排序
            const numDiff = getNodeNumber(a) - getNodeNumber(b);
            if (numDiff !== 0) return numDiff;

            // 数字相同（含都取不到数字）时按原始 id 排，保证顺序确定
            return String(a).localeCompare(String(b));
        });

        // 对每个组内的历史记录按时间戳排序（最新的在前）
        Object.keys(groups).forEach(nodeId => {
            groups[nodeId].sort((a, b) => b.timestamp - a.timestamp);
        });

        // 返回排序后的节点ID数组和分组后的历史记录
        return {
            orderedNodeIds: sortedNodeIds,
            nodeGroups: groups
        };
    }
}

export { HistoryManager };
