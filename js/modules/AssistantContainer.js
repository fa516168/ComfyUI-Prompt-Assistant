import { app } from "../../../scripts/app.js";
import { EventManager } from "../utils/eventManager.js";
import { FEATURES } from "../services/features.js";
import "../lib/Sortable.min.js";

// 锚点位置枚举
export const ANCHOR_POSITION = {
    TOP_LEFT_H: 'top-left-h',
    TOP_LEFT_V: 'top-left-v',
    TOP_CENTER_H: 'top-center-h',
    TOP_RIGHT_H: 'top-right-h',
    TOP_RIGHT_V: 'top-right-v',
    RIGHT_CENTER_V: 'right-center-v',
    BOTTOM_RIGHT_H: 'bottom-right-h',
    BOTTOM_RIGHT_V: 'bottom-right-v',
    BOTTOM_CENTER_H: 'bottom-center-h',
    BOTTOM_LEFT_H: 'bottom-left-h',
    BOTTOM_LEFT_V: 'bottom-left-v',
    LEFT_CENTER_V: 'left-center-v'
};

export class AssistantContainer {
    constructor(options = {}) {
        this.nodeId = options.nodeId;
        this.type = options.type || 'prompt'; // 'prompt' or 'image'
        this.anchorPosition = options.anchorPosition || ANCHOR_POSITION.BOTTOM_RIGHT_H;
        this.offset = options.offset || { x: 0, y: 0 };
        this.enableDragSort = options.enableDragSort !== false;
        this.extraWidth = options.extraWidth || 0;

        // 回调函数
        this.onButtonOrderChange = options.onButtonOrderChange;
        this.shouldCollapse = options.shouldCollapse;

        // 状态
        this.isCollapsed = true;
        this.isTransitioning = false;
        this.isDestroyed = false;
        this.buttons = [];
        this.element = null;
        this.container = null;
        this.hoverArea = null;
        this.indicator = null;
        this.content = null;

        // 定时器
        this._collapseTimer = null;
        this._expandTimer = null;

        // 事件清理函数
        this._cleanupFunctions = [];

        // Sortable 实例
        this._sortable = null;
    }

    render() {
        // 检查是否已销毁
        if (this.isDestroyed) return null;

        // 主容器
        this.element = document.createElement('div');
        this.element.className = `assistant-container-common ${this.type}-assistant-container`;

        // 悬停区域（不可见，用于检测鼠标进入/离开）
        this.hoverArea = document.createElement('div');
        this.hoverArea.className = 'assistant-hover-area';
        this.element.appendChild(this.hoverArea);

        // 指示器（图标）
        this.indicator = document.createElement('div');
        this.indicator.className = `assistant-indicator ${this.type}-assistant-indicator`;

        // 添加入场动画类
        this.indicator.classList.add('indicator-init');

        // 动画结束后移除初始化类
        this.indicator.addEventListener('animationend', () => {
            this.indicator.classList.remove('indicator-init');
        }, { once: true });

        this.element.appendChild(this.indicator);

        this.content = document.createElement('div');
        this.content.className = 'assistant-content';
        this.element.appendChild(this.content);

        // 状态信息容器 (小白：用于显示“已保存”、“未保存”等状态)
        this.statusContainer = document.createElement('div');
        this.statusContainer.className = 'assistant-status-container';
        this.element.appendChild(this.statusContainer);

        // 基于锚点的初始样式
        this.updatePosition();

        // 绑定事件
        this._bindEvents();

        // 设置 Sortable
        if (this.enableDragSort) {
            this._setupSortable();
        }

        return this.element;
    }

    mount(parentElement) {
        if (parentElement) {
            parentElement.appendChild(this.element);
            // 挂载后强制回流/更新尺寸
            requestAnimationFrame(() => this.updateDimensions());
        }
    }

    setIconContent(svgContent) {
        if (this.indicator) {
            this.indicator.innerHTML = svgContent;
        }
    }

    addButton(buttonElement, id) {
        if (!buttonElement) return;
        buttonElement.dataset.id = id; // 用于 Sortable

        // 设置按钮索引，用于递进动画延迟
        const buttonIndex = this.buttons.length;
        buttonElement.style.setProperty('--button-index', buttonIndex);

        this.content.appendChild(buttonElement);
        this.buttons.push({ id, element: buttonElement });

        // 如果是分割线，根据当前布局方向设置类名
        if (buttonElement.classList.contains('prompt-assistant-divider') ||
            buttonElement.classList.contains('image-assistant-divider')) {
            const isVertical = this.anchorPosition.endsWith('-v');
            if (isVertical) {
                buttonElement.classList.add('divider-horizontal');
            }
        }

        this.updateDimensions();
    }

    // 批量添加按钮，如果已存在Sortable，则会遵循Sortable的逻辑（通常append）
    // 如果需要特定顺序，应该在添加前排好序
    addButtons(buttonElementsWithIds) {
        buttonElementsWithIds.forEach(({ element, id }) => {
            this.addButton(element, id);
        });
    }

    // 清空按钮
    clearButtons() {
        this.content.innerHTML = '';
        this.buttons = [];
    }

    setAnchorPosition(position) {
        if (Object.values(ANCHOR_POSITION).includes(position)) {
            this.anchorPosition = position;
            this.updatePosition();
        }
    }

    updatePosition() {
        if (!this.element) return;

        // 保存当前展开/折叠状态
        const wasExpanded = !this.isCollapsed;

        // 重置类名，保持当前状态
        const stateClass = wasExpanded ? 'expanded' : 'collapsed';
        this.element.className = `assistant-container-common ${this.type}-assistant-container ${stateClass}`;

        // 添加布局类名
        this.element.classList.add(`layout-${this.anchorPosition}`);

        // 确保内容容器的 Flex 方向正确
        const isVertical = this.anchorPosition.endsWith('-v');
        if (isVertical) {
            this.content.classList.add('flex-col');
            this.content.classList.remove('flex-row');
        } else {
            this.content.classList.add('flex-row');
            this.content.classList.remove('flex-col');
        }

        // 更新分割线类名：垂直布局时添加 divider-horizontal 类
        this._updateDividerOrientation(isVertical);

        // 触发尺寸重新计算
        this.updateDimensions();
    }

    // 更新分割线方向类名
    _updateDividerOrientation(isVertical) {
        if (!this.content) return;
        const dividers = this.content.querySelectorAll('.prompt-assistant-divider, .image-assistant-divider');
        dividers.forEach(divider => {
            if (isVertical) {
                divider.classList.add('divider-horizontal');
            } else {
                divider.classList.remove('divider-horizontal');
            }
        });
    }

    /**
     * 更新容器尺寸 (优化版：精确计算模式)
     * 废弃了之前的模糊常量映射，改为基于组件实际占用空间的精确累加
     */
    updateDimensions() {
        if (!this.element || !this.content) return;

        // --- 1. 获取所有可见元素 ---
        const elements = Array.from(this.content.children).filter(el =>
            el.style.display !== 'none' &&
            !el.classList.contains('assistant-indicator')
        );

        if (elements.length === 0) return;

        // --- 2. 精确计算所需空间 ---
        // 与 assistant.css 保持一致，预算不足会导致 overflow:hidden 裁切最左侧图标：
        // 按钮 18px + 左右 margin 2px = 22px；分隔线 1px + 左右 margin 1px = 3px；
        // 容器左右各 1px padding + 1px border = 4px
        const containerPadding = 4; // 容器左右总内边距（含边框）
        const buttonWidth = 22;      // 每个按钮占用的宽度（含边距）
        const dividerWidth = 3;      // 分隔线占用的宽度（含边距）

        let totalDimension = containerPadding;

        elements.forEach(el => {
            if (el.classList.contains('prompt-assistant-divider') || 
                el.classList.contains('image-assistant-divider')) {
                totalDimension += dividerWidth;
            } else {
                totalDimension += buttonWidth;
            }
        });

        // 向上取整并设置最小值，防止意外裁切
        const finalDimension = Math.ceil(totalDimension + (this.extraWidth || 0));

        // --- 3. 应用尺寸 ---
        const isVertical = this.anchorPosition.endsWith('-v');
        if (isVertical) {
            // 竖向布局：宽度固定，高度动态
            this.element.style.setProperty('--expanded-width', `24px`);
            this.element.style.setProperty('--expanded-height', `${finalDimension}px`);
        } else {
            // 横向布局：高度固定，宽度动态
            this.element.style.setProperty('--expanded-width', `${finalDimension}px`);
            this.element.style.setProperty('--expanded-height', `24px`);
        }
    }

    _bindEvents() {
        // 恢复官方交互：悬停展开，离开后自动折叠
        const onMouseEnter = () => {
            // 检查是否启用了悬停自动展开
            if (FEATURES && FEATURES.autoExpandOnHover === false) {
                // 如果关闭了悬停自动展开，则不执行展开
                return;
            }
            if (this._collapseTimer) {
                clearTimeout(this._collapseTimer);
                this._collapseTimer = null;
            }
            if (this._expandTimer) {
                clearTimeout(this._expandTimer);
            }
            this._expandTimer = setTimeout(() => {
                this._expandTimer = null;
                this.expand();
            }, 30);
        };

        const onMouseLeave = () => {
            // 如果当前已经展开，无论 autoExpandOnHover 设置如何，都执行折叠
            if (!this.isCollapsed) {
                this.triggerAutoCollapse();
            }
        };

        // 点击图标的处理：用于关闭悬停自动展开时，点击才展开
        const onClickExpand = (e) => {
            // 只在折叠状态下处理点击展开
            if (!this.isCollapsed) return;
            
            // 只在悬停自动展开关闭时，才通过点击触发展开
            if (FEATURES && FEATURES.autoExpandOnHover === false) {
                e.stopPropagation();
                e.preventDefault();
                this.expand();
            }
        };

        // 小白：容器负责展开后的离开检测，hoverArea 只负责折叠态下扩大命中区
        const hoverTargets = [this.element, this.hoverArea].filter(Boolean);
        hoverTargets.forEach((target) => {
            this._cleanupFunctions.push(EventManager.addDOMListener(target, 'mouseenter', onMouseEnter));
            this._cleanupFunctions.push(EventManager.addDOMListener(target, 'mouseleave', onMouseLeave));
            // 添加点击事件，用于关闭悬停自动展开时点击展开
            this._cleanupFunctions.push(EventManager.addDOMListener(target, 'click', onClickExpand));
        });
    }

    expand() {
        // 检查是否已销毁
        if (this.isDestroyed) return;

        // 清除任何挂起的折叠定时器
        if (this._collapseTimer) {
            clearTimeout(this._collapseTimer);
            this._collapseTimer = null;
        }

        // 先更新尺寸，确保 CSS 变量在展开前就设置好
        this.updateDimensions();

        // 根据锚点位置调整按钮递进动画索引
        this._updateButtonStaggerIndex();

        // 立即展开
        this.isCollapsed = false;
        this.element.classList.remove('collapsed');
        this.element.classList.add('expanded');

        // 显示内容
        if (this.content) {
            this.content.style.opacity = '1';
            this.content.style.pointerEvents = 'auto';
        }
    }

    // 根据锚点位置调整按钮递进动画索引
    _updateButtonStaggerIndex() {
        if (!this.content) return;

        const children = Array.from(this.content.children);
        const totalButtons = children.length;

        // 判断是否需要反向索引
        // 右侧布局向左展开、底部布局向上展开时，需要反向（最后的按钮先显示）
        const needReverse = this._isReverseStaggerDirection();

        children.forEach((child, index) => {
            const staggerIndex = needReverse ? (totalButtons - 1 - index) : index;
            child.style.setProperty('--button-index', staggerIndex);
        });
    }

    // 判断递进动画是否需要反向
    _isReverseStaggerDirection() {
        // 从右侧/底部展开的布局需要反向
        // right 布局：从右向左展开，最右边的按钮先显示
        // bottom-v 布局：从下向上展开，最下面的按钮先显示
        const pos = this.anchorPosition;

        // 横向布局：右侧的需要反向
        if (pos.includes('right') && pos.endsWith('-h')) {
            return true;
        }
        // 竖向布局：底部的需要反向（column-reverse）
        if (pos.includes('bottom') && pos.endsWith('-v')) {
            return true;
        }

        return false;
    }

    collapse() {
        // 检查是否已销毁
        if (this.isDestroyed) return;

        // 手动模式下不检查 shouldCollapse，直接折叠 (小白：手动点的时候就直接关掉)
        this.isCollapsed = true;
        this.element.classList.remove('expanded');
        this.element.classList.add('collapsed');

        // 隐藏内容
        if (this.content) {
            this.content.style.opacity = '0';
            this.content.style.pointerEvents = 'none';
        }
    }

    triggerAutoCollapse(delay = 3000) {
        if (this.isDestroyed) return;

        if (this._expandTimer) {
            clearTimeout(this._expandTimer);
            this._expandTimer = null;
        }

        if (this._collapseTimer) {
            clearTimeout(this._collapseTimer);
        }

        this._collapseTimer = setTimeout(() => {
            this._collapseTimer = null;

            if (this.isDestroyed || this.isCollapsed) {
                return;
            }

            const shouldCollapse = !this.shouldCollapse || this.shouldCollapse();
            const isMouseInside = this._isMouseInsideHoverArea();

            if (!shouldCollapse) {
                return;
            }

            if (isMouseInside) {
                return;
            }

            this.collapse();
        }, delay);
    }

    _isMouseInsideHoverArea() {
        if (!this.element) return false;
        const hoveredElements = document.querySelectorAll(':hover');
        for (const el of hoveredElements) {
            if (this.element.contains(el) || el === this.element) {
                return true;
            }
        }
        return false;
    }

    // ---检测鼠标是否仍在热区内---
    _checkMouseStillInHoverArea() {
        if (!this.element) return;

        // 使用 requestAnimationFrame 确保 DOM 已更新
        requestAnimationFrame(() => {
            // 获取当前鼠标位置下的元素
            const hoveredElements = document.querySelectorAll(':hover');

            // 检查小助手容器或其子元素是否被悬停
            let isMouseInside = false;
            for (const el of hoveredElements) {
                if (this.element.contains(el) || el === this.element) {
                    isMouseInside = true;
                    break;
                }
            }

            // 如果鼠标仍在热区内，且当前是折叠状态，则触发展开
            if (isMouseInside && this.isCollapsed) {
                this.expand();
            }
        });
    }

    _setupSortable() {
        if (!this.content) return;

        this._sortable = new Sortable(this.content, {
            animation: 150,
            ghostClass: 'sortable-ghost',
            onEnd: (evt) => {
                const newOrder = Array.from(this.content.children)
                    .map(el => el.dataset.id)
                    .filter(Boolean);

                // 保存排序
                if (this.onButtonOrderChange) {
                    this.onButtonOrderChange(newOrder);
                }

                // 持久化到 settings
                this._saveOrderToSettings(newOrder);
            }
        });
    }

    _saveOrderToSettings(order) {
        const settingKey = `PromptAssistant.ButtonOrder.${this.type}`;
        // 使用 app.ui.settings 保存
        // ComfyUI 设置通常通过 app.ui.settings.setSettingValue(id, value) 设置
        if (app.ui && app.ui.settings) {
            app.ui.settings.setSettingValue(settingKey, JSON.stringify(order));
        }
    }

    restoreOrder() {
        const settingKey = `PromptAssistant.ButtonOrder.${this.type}`;
        if (!app.ui || !app.ui.settings) return;

        const orderStr = app.ui.settings.getSettingValue(settingKey);
        if (!orderStr) return;

        try {
            const order = JSON.parse(orderStr);
            if (!Array.isArray(order) || order.length === 0) return;

            // 按ID创建现有按钮的映射
            const buttonMap = new Map();
            Array.from(this.content.children).forEach(el => {
                if (el.dataset.id) {
                    buttonMap.set(el.dataset.id, el);
                }
            });

            // 按保存的顺序恢复按钮位置,新增按钮放在末尾
            const existingButtons = Array.from(this.content.children);
            const orderedIds = new Set(order);

            // 首先追加排序后的项
            order.forEach(id => {
                const el = buttonMap.get(id);
                if (el) {
                    this.content.appendChild(el);
                }
            });

            // 然后追加任何剩余项，如果它们不在顺序列表中
            existingButtons.forEach(el => {
                if (el.dataset.id && !orderedIds.has(el.dataset.id)) {
                    this.content.appendChild(el);
                }
            });

            this.updateDimensions();
        } catch (e) {
            logger.warn("[PromptAssistant] 恢复按钮顺序失败:", e);
        }
    }

    /**
     * 更新状态显示
     * @param {string} status - 'saved', 'unsaved', 'saving', 'error'
     * @param {string} message - 提示消息
     * @param {number} timestamp - 最后保存时间
     */
    updateStatus(status, message, timestamp) {
        if (!this.statusContainer) return;

        // 清空现有内容
        this.statusContainer.innerHTML = '';
        this.statusContainer.className = `assistant-status-container status-${status}`;

        // 创建状态图标/点
        const dot = document.createElement('span');
        dot.className = 'status-dot';
        this.statusContainer.appendChild(dot);

        // 创建消息文本
        const text = document.createElement('span');
        text.className = 'status-text';
        text.textContent = message || '';
        this.statusContainer.appendChild(text);

        // 如果有时间戳，显示最后保存时间
        if (timestamp) {
            const time = document.createElement('span');
            time.className = 'status-time';
            const date = new Date(timestamp);
            time.textContent = ` (${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}:${date.getSeconds().toString().padStart(2, '0')})`;
            this.statusContainer.appendChild(time);
        }

        // 同时更新指示器（图标）的状态，使其在折叠时也能有所体现
        if (this.indicator) {
            this.indicator.dataset.status = status;
            if (status === 'unsaved') {
                this.indicator.classList.add('has-unsaved');
            } else {
                this.indicator.classList.remove('has-unsaved');
            }
        }
    }

    destroy() {
        // 防止重复销毁
        if (this.isDestroyed) return;
        this.isDestroyed = true;

        // 清理定时器
        if (this._collapseTimer) {
            clearTimeout(this._collapseTimer);
            this._collapseTimer = null;
        }
        if (this._expandTimer) {
            clearTimeout(this._expandTimer);
            this._expandTimer = null;
        }

        // 清理监听器
        this._cleanupFunctions.forEach(fn => fn && fn());
        this._cleanupFunctions = [];

        // 销毁 Sortable
        if (this._sortable) {
            this._sortable.destroy();
            this._sortable = null;
        }

        // 移除元素
        if (this.element && this.element.parentNode) {
            this.element.parentNode.removeChild(this.element);
        }

        // 清空所有引用
        this.element = null;
        this.container = null;
        this.content = null;
        this.indicator = null;
        this.hoverArea = null;
        this.buttons = [];
    }
}
