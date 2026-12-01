'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Views, reconcileTaskList, bindTasksContainerDelegation } = require('./views');

// Minimal DOM mock sufficient to verify keyed reconciliation and single-listener delegation without extra packages
class MockElement {
    constructor(tagName = 'div', ownerDocument = null) {
        this.tagName = tagName.toUpperCase();
        this.ownerDocument = ownerDocument;
        this.children = [];
        this.parentNode = null;
        this.dataset = {};
        this.style = {};
        this.attributes = {};
        this.listeners = new Map();
        this._className = '';
        this._textContent = '';
        this._html = '';
        this.open = false;
    }

    set className(val) { this._className = String(val || ''); }
    get className() { return this._className; }

    set textContent(val) { this._textContent = String(val || ''); }
    get textContent() { return this._textContent; }

    set innerHTML(val) {
        this._html = String(val || '');
        if (this._html.includes('task-item-group')) {
            const idMatch = this._html.match(/data-task-id="([^"]+)"/);
            const sigMatch = this._html.match(/data-render-sig="([^"]+)"/);
            const group = new MockElement('div', this.ownerDocument);
            group.className = 'task-item-group';
            group.dataset.taskId = idMatch ? idMatch[1] : '';
            group.dataset.renderSig = sigMatch
                ? sigMatch[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
                : '';
            const innerRow = new MockElement('div', this.ownerDocument);
            innerRow.className = 'task-row-3d task-compact-row';
            innerRow.dataset.taskId = group.dataset.taskId;
            innerRow._html = this._html;

            const details = new MockElement('details', this.ownerDocument);
            details.className = 'subtask-create';
            innerRow.appendChild(details);
            group.appendChild(innerRow);
            this.children = [group];
            group.parentNode = this;
        } else {
            this.children = [];
        }
    }
    get innerHTML() { return this._html; }
    get firstElementChild() { return this.children[0] || null; }

    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k]; }

    appendChild(child) {
        if (child.parentNode && child.parentNode !== this) {
            child.parentNode.children = child.parentNode.children.filter(c => c !== child);
        }
        const existingIdx = this.children.indexOf(child);
        if (existingIdx !== -1) this.children.splice(existingIdx, 1);
        child.parentNode = this;
        this.children.push(child);
        return child;
    }

    insertBefore(newNode, refNode) {
        if (!refNode) return this.appendChild(newNode);
        if (newNode.parentNode && newNode.parentNode !== this) {
            newNode.parentNode.children = newNode.parentNode.children.filter(c => c !== newNode);
        }
        const existingIdx = this.children.indexOf(newNode);
        if (existingIdx !== -1) this.children.splice(existingIdx, 1);
        const refIdx = this.children.indexOf(refNode);
        if (refIdx === -1) return this.appendChild(newNode);
        newNode.parentNode = this;
        this.children.splice(refIdx, 0, newNode);
        return newNode;
    }

    replaceChildren(...nodes) {
        this.children = [];
        for (const n of nodes) this.appendChild(n);
    }

    remove() {
        if (this.parentNode) {
            this.parentNode.children = this.parentNode.children.filter(c => c !== this);
            this.parentNode = null;
        }
    }

    querySelector(selector) {
        const cls = selector.includes('.') ? selector.split('.').pop() : null;
        const walk = (node) => {
            for (const c of node.children) {
                if (cls && c.className.split(/\s+/).includes(cls)) return c;
                const found = walk(c);
                if (found) return found;
            }
            return null;
        };
        return walk(this);
    }

    closest(selector) {
        const cls = selector.startsWith('.') ? selector.slice(1) : selector;
        let cur = this;
        while (cur) {
            if (cur.className && cur.className.split(/\s+/).includes(cls)) return cur;
            cur = cur.parentNode;
        }
        return null;
    }

    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
    }

    dispatchEvent(event) {
        let cur = event.target;
        while (cur) {
            const list = cur.listeners.get(event.type) || [];
            for (const fn of list) fn(event);
            cur = cur.parentNode;
        }
    }
}

class MockDocument {
    createElement(tag) {
        return new MockElement(tag, this);
    }
}

async function run() {
    console.log('=== STARTING FRONTEND RENDERING & DELEGATION TEST SUITE ===\n');

    // 1. Static assertions on main.js and views.js
    const mainJs = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
    assert.ok(!mainJs.includes('tasksContainer.innerHTML ='), 'main.js must not wipe tasksContainer.innerHTML');
    assert.ok(!mainJs.includes('bindTaskRowActions'), 'main.js must not re-bind per-row task listeners');
    assert.ok(mainJs.includes('bindTasksContainerDelegation'), 'main.js must use bindTasksContainerDelegation');
    assert.ok(mainJs.includes('reconcileTaskList'), 'main.js must use reconcileTaskList');
    console.log('[PASS] Static check: zero innerHTML rewrites or per-row listener re-binding in main.js.');

    // 2. Keyed reconciliation preserves unchanged DOM nodes & forbids innerHTML overwrites
    const doc = new MockDocument();
    const container = doc.createElement('div');
    container.id = 'tasks-container';

    const workers = [{ id: 10, name: 'Worker One' }];
    const task1 = { id: 1, projectId: 1, title: 'Alpha', status: 'In Progress', progress: 10, subtasks: [] };
    const task2 = { id: 2, projectId: 1, title: 'Beta', status: 'In Progress', progress: 20, subtasks: [] };
    const task3 = { id: 3, projectId: 1, title: 'Gamma', status: 'Completed', progress: 100, subtasks: [] };

    reconcileTaskList(container, [task1, task2, task3], workers, { doc });
    assert.strictEqual(container.children.length, 3);

    // Guard container.innerHTML so any rewrite attempt throws immediately
    Object.defineProperty(container, 'innerHTML', {
        set() { throw new Error('Forbidden tasksContainer.innerHTML rewrite detected!'); },
        get() { return ''; }
    });

    const refTask1 = container.children[0];
    const refTask2 = container.children[1];
    refTask2.querySelector('details.subtask-create').open = true;

    // Update: task1 unchanged, task2 progress updated to 60, task3 removed, task4 added
    const task2Updated = { ...task2, progress: 60 };
    const task4 = { id: 4, projectId: 1, title: 'Delta', status: 'In Progress', progress: 0, subtasks: [] };

    reconcileTaskList(container, [task1, task2Updated, task4], workers, { doc });
    assert.strictEqual(container.children.length, 3);
    assert.deepStrictEqual(container.children.map(c => c.dataset.taskId), ['1', '2', '4']);
    assert.strictEqual(container.children[0], refTask1, 'Unchanged task1 DOM node reference must be preserved');
    assert.strictEqual(container.children[1], refTask2, 'Updated task2 keyed DOM node reference must be preserved');
    assert.strictEqual(refTask2.querySelector('details.subtask-create').open, true, 'Open details state on task2 must survive keyed update');
    assert.ok(refTask2.children[0]._html.includes('60%'), 'Updated task2 content must reflect new progress');

    // Append mode (Load More)
    const task5 = { id: 5, projectId: 1, title: 'Epsilon', status: 'In Progress', progress: 5, subtasks: [] };
    reconcileTaskList(container, [task5], workers, { append: true, doc });
    assert.deepStrictEqual(container.children.map(c => c.dataset.taskId), ['1', '2', '4', '5']);
    assert.strictEqual(container.children[0], refTask1, 'Appending must preserve all existing task nodes');

    // Empty state without innerHTML
    reconcileTaskList(container, [], workers, { doc });
    assert.strictEqual(container.children.length, 1);
    assert.strictEqual(container.children[0].className, 'no-tasks-msg');
    console.log('[PASS] Keyed reconciliation preserves DOM identity, open state, and order without innerHTML rewrites.');

    // 3. Single delegated listener handles initial & dynamically appended rows without re-binding
    reconcileTaskList(container, [task1], workers, { doc });
    const calls = [];
    const firstBind = bindTasksContainerDelegation(container, {
        onEdit: (btn) => calls.push(['edit', btn.dataset.taskId]),
        onDelete: (btn) => calls.push(['delete', btn.dataset.taskId]),
        onReviewSubtask: (btn) => calls.push(['review', btn.dataset.subtaskId]),
        onReassign: (sel) => calls.push(['reassign', sel.dataset.taskId]),
        onCreateSubtask: (form, ev) => { ev.preventDefault(); calls.push(['subtask', form.dataset.taskId]); }
    });
    const secondBind = bindTasksContainerDelegation(container, {});
    assert.strictEqual(firstBind, true);
    assert.strictEqual(secondBind, false, 'Delegation must not bind duplicate listeners');
    assert.strictEqual(container.listeners.get('click').length, 1);
    assert.strictEqual(container.listeners.get('change').length, 1);
    assert.strictEqual(container.listeners.get('submit').length, 1);
    assert.strictEqual(container.listeners.get('click')[0], container.listeners.get('change')[0], 'Must use single shared event handler');

    // Dynamically add task4 after binding, and verify delegated events still fire
    reconcileTaskList(container, [task4], workers, { append: true, doc });
    const row4 = container.children[1];
    const editBtn = doc.createElement('button');
    editBtn.className = 'edit-task-btn';
    editBtn.dataset.taskId = '4';
    row4.appendChild(editBtn);

    const reassignSel = doc.createElement('select');
    reassignSel.className = 'reassign-task-select';
    reassignSel.dataset.taskId = '4';
    row4.appendChild(reassignSel);

    const subForm = doc.createElement('form');
    subForm.className = 'create-subtask-form';
    subForm.dataset.taskId = '4';
    row4.appendChild(subForm);

    container.dispatchEvent({ type: 'click', target: editBtn });
    container.dispatchEvent({ type: 'change', target: reassignSel });
    container.dispatchEvent({ type: 'submit', target: subForm, preventDefault() {} });

    assert.deepStrictEqual(calls, [['edit', '4'], ['reassign', '4'], ['subtask', '4']]);
    console.log('[PASS] Single delegated listener handles dynamically reconciled rows with zero re-binding.');

    console.log('\n=== ALL FRONTEND RENDERING TESTS PASSED! ===\n');
}

run().catch((err) => {
    console.error('Frontend rendering test failed:', err);
    process.exit(1);
});
