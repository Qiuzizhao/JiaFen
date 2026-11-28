"""Per-account website settings."""
import re
from datetime import date


SCORE_LINKS = {'student_score_updates_group': True, 'class_score_updates_students': False}


def init_app_settings(db):
    db.execute('CREATE TABLE IF NOT EXISTS app_settings ('
               'owner_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, average_start_date TEXT)')
    columns = {row[1] for row in db.execute('PRAGMA table_info(app_settings)')}
    for key, default in SCORE_LINKS.items():
        if key not in columns:
            db.execute(f'ALTER TABLE app_settings ADD COLUMN {key} INTEGER NOT NULL DEFAULT {int(default)}')


def account_settings(db, uid):
    row = db.execute('SELECT * FROM app_settings WHERE owner_id=?', (uid,)).fetchone()
    if row is None:
        return {'average_start_date': None, **SCORE_LINKS}
    return {'average_start_date': row['average_start_date'], **{key: bool(row[key]) for key in SCORE_LINKS}}


def validate_start_date(value):
    if value is None or value == '':
        return None
    if not isinstance(value, str) or not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', value):
        raise ValueError('请选择有效的起始日期')
    try:
        parsed = date.fromisoformat(value)
        if not 1900 <= parsed.year <= 9998:
            raise ValueError()
    except ValueError:
        raise ValueError('请选择1900年至9998年之间的有效日期') from None
    return value


def validate_settings(data):
    if not isinstance(data, dict):
        raise ValueError('设置无效')
    result = {}
    if 'average_start_date' in data:
        result['average_start_date'] = validate_start_date(data['average_start_date'])
    for key in SCORE_LINKS:
        if key in data:
            if type(data[key]) is not bool:
                raise ValueError('记分联动开关无效')
            result[key] = data[key]
    if not result:
        raise ValueError('没有可保存的设置')
    return result


def save_account_settings(db, uid, data):
    db.execute('INSERT OR IGNORE INTO app_settings(owner_id) VALUES(?)', (uid,))
    for key, value in data.items():
        db.execute(f'UPDATE app_settings SET {key}=? WHERE owner_id=?', (value, uid))


def register_settings_routes(app, get_db, current_user, login_required, broadcast):
    from flask import request, jsonify

    @app.route('/api/settings', methods=['GET', 'PUT'])
    @login_required
    def settings():
        db, uid = get_db(), current_user()['id']
        if request.method == 'PUT':
            data = request.get_json(silent=True)
            try:
                settings = validate_settings(data)
            except ValueError as exc:
                return jsonify({'error': str(exc)}), 400
            save_account_settings(db, uid, settings)
            db.commit()
            broadcast({'kind': 'settings', 'client': (data.get('client') or '')[:32]})
        return jsonify(account_settings(db, uid))
