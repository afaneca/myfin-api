import { describe, expect, test } from 'vitest';
import { isAllowedRedirectUri, matchRedirectUri } from '../../../src/mcp/oauth/redirectUris.js';

describe('redirect URI rules', () => {
  test('allows https, loopback http and private-use schemes', () => {
    expect(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(isAllowedRedirectUri('http://localhost:33418/callback')).toBe(true);
    expect(isAllowedRedirectUri('http://127.0.0.1:8080/cb')).toBe(true);
    expect(isAllowedRedirectUri('http://[::1]/cb')).toBe(true);
    expect(isAllowedRedirectUri('cursor://anysphere.cursor-mcp/oauth/callback')).toBe(true);
  });

  test('refuses plain http, fragments, credentials and dangerous schemes', () => {
    expect(isAllowedRedirectUri('http://evil.example/cb')).toBe(false);
    expect(isAllowedRedirectUri('https://app.example/cb#frag')).toBe(false);
    expect(isAllowedRedirectUri('https://user:pw@app.example/cb')).toBe(false);
    expect(isAllowedRedirectUri('javascript:alert(1)')).toBe(false);
    expect(isAllowedRedirectUri('data:text/html,hi')).toBe(false);
    expect(isAllowedRedirectUri('not a url')).toBe(false);
    expect(isAllowedRedirectUri(42)).toBe(false);
  });

  test('matching is exact for non-loopback redirects', () => {
    const registered = ['https://app.example/cb'];
    expect(matchRedirectUri('https://app.example/cb', registered)).toBe(true);
    expect(matchRedirectUri('https://app.example/cb/', registered)).toBe(false);
    expect(matchRedirectUri('https://app.example/cb?x=1', registered)).toBe(false);
    expect(matchRedirectUri('https://APP.example/cb', registered)).toBe(false);
    expect(matchRedirectUri('https://app.example.evil/cb', registered)).toBe(false);
    expect(matchRedirectUri(undefined, registered)).toBe(false);
  });

  test('loopback redirects may change port but nothing else', () => {
    const registered = ['http://127.0.0.1:5000/callback'];
    expect(matchRedirectUri('http://127.0.0.1:61234/callback', registered)).toBe(true);
    expect(matchRedirectUri('http://127.0.0.1:61234/other', registered)).toBe(false);
    expect(matchRedirectUri('http://localhost:61234/callback', registered)).toBe(false);
    expect(matchRedirectUri('https://127.0.0.1:61234/callback', registered)).toBe(false);
  });
});
