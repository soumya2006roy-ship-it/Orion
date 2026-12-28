'use strict';

const fs = require('fs');
const path = require('path');

const root = __dirname;
const publicDir = path.join(root, 'public');
const publicAssets = [
    'style.css',
    'main.js',
    'views.js',
    'router.js',
    'data_store.js',
    'hero.png'
];

fs.mkdirSync(publicDir, { recursive: true });
for (const asset of publicAssets) {
    fs.copyFileSync(path.join(root, asset), path.join(publicDir, asset));
}
