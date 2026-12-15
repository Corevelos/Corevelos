"""Finish n8n owner setup before the hosted runtime reports ready."""
import http.client
import json
from pathlib import Path
import sys
import time


def initialize_n8n(entries, port=5678):
    environment = dict(entry.decode('utf-8').split('=', 1)
                       for entry in Path(entries).read_bytes().split(b'\0') if entry)
    email = environment.get('N8N_INITIAL_OWNER_EMAIL')
    password = environment.get('N8N_INITIAL_OWNER_PASSWORD')
    if not email or not password:
        raise ValueError('Initial n8n owner credentials are missing')
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        connection = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
        try:
            connection.request('GET', '/rest/settings')
            response = connection.getresponse()
            data = response.read()
            if response.status != 200:
                time.sleep(1)
                continue
            try:
                payload = json.loads(data)
            except ValueError:
                # n8n can return HTTP 200 with an empty or startup-HTML body before /rest/settings is ready.
                time.sleep(1)
                continue
            if not isinstance(payload, dict):
                time.sleep(1)
                continue
            user_mgmt = (payload.get('data') or {}).get('userManagement')
            setup = user_mgmt.get('showSetupOnFirstLoad') if isinstance(user_mgmt, dict) else None
            if setup is False:
                return
            if setup is not True:
                time.sleep(1)
                continue
            connection.request('POST', '/rest/owner/setup', body=json.dumps({
                'email': email, 'password': password, 'firstName': 'Workspace', 'lastName': 'Admin',
            }), headers={'Content-Type': 'application/json'})
            response = connection.getresponse()
            response.read()
            if response.status != 200:
                raise ValueError('n8n owner setup failed. Check the initial email and password requirements.')
            return
        except (OSError, http.client.HTTPException):
            time.sleep(1)
        finally:
            connection.close()
    raise ValueError('n8n owner setup did not complete before the startup deadline')


if __name__ == '__main__':
    initialize_n8n(sys.argv[1], int(sys.argv[2]))
