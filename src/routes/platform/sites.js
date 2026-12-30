import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';

/** The public site at / (from /public_website) and the developer site at /developers/ (from /developer_website). */
const dir = (name) => fileURLToPath(new URL(`../../../${name}/`, import.meta.url));

function site(root) {
  const files = express.static(root, {
    setHeaders(res, file) {
      // Files in /assets have a hash in their name. Pages can change with every deploy.
      res.setHeader('Cache-Control', file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : file.endsWith('.html') ? 'no-cache' : 'public, max-age=86400');
      res.setHeader('X-Frame-Options', 'DENY');
    },
  });
  const lost = path.join(root, '404.html');
  return [files, (req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) || !req.accepts('html') || /^\/(api|ws|graph|work|hooks|file|bot\d)/.test(req.originalUrl) || !fs.existsSync(lost)) return next();
    res.status(404).setHeader('Cache-Control', 'no-cache');
    res.sendFile(lost);
  }];
}
export const developerSite = site(dir('developers'));
export const publicSite = site(dir('website'));
