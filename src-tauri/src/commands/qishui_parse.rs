//! 汽水账号接口响应解析：资料、歌单列表、歌单曲目与曲目映射。
//!
//! 只保留展示字段与洛雪脚本需要的目录字段（`vid`、`bit_rates` 等），
//! 不复制 `player_info`、`preview`、`url`、`token` 等播放凭据或临时地址。

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::qishui_protocol::{car_cover, cover_url, strip_tags, text_of, value_text};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QishuiProfile {
    pub uid: String,
    pub nickname: String,
    pub avatar_url: Option<String>,
    pub douyin_id: String,
    pub is_vip: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QishuiPlaylistItem {
    pub id: String,
    pub name: String,
    pub creator: String,
    pub song_count: Option<i64>,
    pub artwork: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QishuiPlaylistsPage {
    pub items: Vec<QishuiPlaylistItem>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QishuiPlaylistTracks {
    pub title: String,
    pub songs: Vec<QishuiSong>,
    pub next_cursor: Option<String>,
}

/// 前端 `IMusic.IMusicItem` 形态的汽水曲目；`raw` 为脚本兼容的目录 track。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct QishuiSong {
    pub id: String,
    pub platform: &'static str,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub artwork: Option<String>,
    pub duration: Option<f64>,
    #[serde(rename = "songmid")]
    pub song_mid: String,
    pub raw: Value,
}

/// 车机歌单元数据（详情请求需要的参数）；只保存在当前登录会话内存中。
#[derive(Debug, Clone)]
pub struct CarPlaylist {
    pub item: QishuiPlaylistItem,
    pub owner_id: Option<String>,
    pub is_private: Option<bool>,
    pub playlist_type: Option<i64>,
}

impl CarPlaylist {
    /// 明确公开的普通歌单可匿名读目录；私密、可见性未知与「我喜欢」需带本人 user_id。
    pub fn is_explicitly_public(&self) -> bool {
        self.is_private == Some(false) && self.playlist_type != Some(1)
    }
}

fn as_obj(value: Option<&Value>) -> Option<&Map<String, Value>> {
    value.and_then(Value::as_object)
}

fn as_arr(value: Option<&Value>) -> Option<&Vec<Value>> {
    value.and_then(Value::as_array)
}

fn clean_text(value: &str) -> String {
    strip_tags(value)
}

fn parse_bool_text(value: &str) -> Option<bool> {
    match value.to_ascii_lowercase().as_str() {
        "true" | "1" => Some(true),
        "false" | "0" => Some(false),
        _ => None,
    }
}

fn first_avatar(info: &Map<String, Value>) -> Option<String> {
    for key in [
        "avatar_url",
        "avatar",
        "thumb_avatar_url",
        "medium_avatar_url",
    ] {
        let text = info.get(key).map(value_text).unwrap_or_default();
        if text.starts_with("https://") {
            return Some(text);
        }
    }
    let avatar = as_obj(info.get("avatar_larger")).or_else(|| as_obj(info.get("avatar_thumb")))?;
    let urls = as_arr(avatar.get("url_list")).or_else(|| as_arr(avatar.get("urls")))?;
    let first = urls.first().map(value_text).unwrap_or_default();
    first.starts_with("https://").then_some(first)
}

fn profile_from_info(info: &Map<String, Value>) -> Result<QishuiProfile, String> {
    let uid = text_of(
        Some(&Value::Object(info.clone())),
        &["id", "uid", "user_id", "user_id_str"],
    );
    if uid.is_empty() {
        return Err("汽水账号资料缺少用户 ID".to_string());
    }
    let nickname = text_of(
        Some(&Value::Object(info.clone())),
        &["nickname", "name", "screen_name"],
    );
    let douyin_id = text_of(
        Some(&Value::Object(info.clone())),
        &["douyin_id", "unique_id", "short_id"],
    );
    let is_vip =
        parse_bool_text(&info.get("is_vip").map(value_text).unwrap_or_default()).unwrap_or(false);
    Ok(QishuiProfile {
        uid,
        nickname,
        avatar_url: first_avatar(info),
        douyin_id,
        is_vip,
    })
}

/// 车机协议 /me/info/ 的 my_info。
pub fn profile_from_car(root: &Value) -> Result<QishuiProfile, String> {
    let info = as_obj(root.get("my_info"))
        .or_else(|| root.as_object())
        .ok_or_else(|| "汽水账号资料缺少用户 ID".to_string())?;
    profile_from_info(info)
}

/// PC passport /luna/pc/me 资料（可能嵌套 data.data）。
pub fn profile(root: &Value) -> Result<QishuiProfile, String> {
    let root_obj = root
        .as_object()
        .ok_or_else(|| "汽水账号资料缺少用户 ID".to_string())?;
    let data = as_obj(root.get("data")).unwrap_or(root_obj);
    let nested = as_obj(data.get("data"));
    let info = as_obj(data.get("my_info"))
        .or_else(|| as_obj(data.get("user")))
        .or_else(|| nested.and_then(|n| as_obj(n.get("my_info"))))
        .or_else(|| nested.and_then(|n| as_obj(n.get("user"))))
        .or_else(|| nested)
        .unwrap_or(data);
    profile_from_info(info)
}

fn map_playlist(playlist: &Map<String, Value>) -> Option<QishuiPlaylistItem> {
    let id = text_of(
        Some(&Value::Object(playlist.clone())),
        &["id", "playlist_id"],
    );
    if id.is_empty() || id == "0" {
        return None;
    }
    let name = clean_text(&text_of(
        Some(&Value::Object(playlist.clone())),
        &["title", "name"],
    ));
    if name.is_empty() {
        return None;
    }
    let cover = cover_url(
        playlist
            .get("url_cover")
            .or_else(|| playlist.get("cover"))
            .or_else(|| playlist.get("cover_url")),
    );
    let count = ["count_tracks", "track_count", "song_count", "resource_cnt"]
        .iter()
        .find_map(|key| playlist.get(*key).map(value_text))
        .and_then(|text| text.parse::<i64>().ok())
        .filter(|count| *count >= 0);
    let creator = as_obj(playlist.get("owner"))
        .map(|owner| text_of(Some(&Value::Object(owner.clone())), &["nickname", "name"]))
        .unwrap_or_default();
    Some(QishuiPlaylistItem {
        id,
        name,
        creator,
        song_count: count,
        artwork: cover,
    })
}

/// 车机歌单：base_info + relation_info.owner + display_info.url_cover + resource_cnt。
pub fn car_playlist(playlist: &Map<String, Value>) -> Option<QishuiPlaylistItem> {
    let base = as_obj(playlist.get("base_info")).unwrap_or(playlist);
    let id = text_of(Some(&Value::Object(base.clone())), &["id", "playlist_id"]);
    if id.is_empty() || id == "0" {
        return None;
    }
    let name = clean_text(&text_of(
        Some(&Value::Object(base.clone())),
        &["title", "name"],
    ));
    if name.is_empty() {
        return None;
    }
    let cover = car_cover(as_obj(playlist.get("display_info")).and_then(|d| d.get("url_cover")));
    let count = ["track_cnt", "count_tracks", "track_count", "song_count"]
        .iter()
        .find_map(|key| {
            as_obj(playlist.get("resource_cnt"))
                .and_then(|cnt| cnt.get(*key))
                .map(value_text)
                .and_then(|text| text.parse::<i64>().ok())
                .filter(|value| *value >= 0)
                .or_else(|| {
                    playlist
                        .get(*key)
                        .map(value_text)
                        .and_then(|text| text.parse::<i64>().ok())
                        .filter(|value| *value >= 0)
                })
        });
    let creator = as_obj(playlist.get("relation_info"))
        .and_then(|relation| as_obj(relation.get("owner")))
        .map(|owner| text_of(Some(&Value::Object(owner.clone())), &["nickname", "name"]))
        .unwrap_or_default();
    Some(QishuiPlaylistItem {
        id,
        name,
        creator,
        song_count: count,
        artwork: cover,
    })
}

pub fn car_playlist_metadata(
    playlist: &Map<String, Value>,
    default_owner: Option<&str>,
) -> Option<CarPlaylist> {
    let item = car_playlist(playlist)?;
    let base = as_obj(playlist.get("base_info")).unwrap_or(playlist);
    let is_private = parse_bool_text(&base.get("is_private").map(value_text).unwrap_or_default());
    let playlist_type = base
        .get("type")
        .map(value_text)
        .and_then(|text| text.parse::<i64>().ok());
    let owner_candidates = [
        base.get("owner_id")
            .map(value_text)
            .filter(|text| !text.is_empty()),
        as_obj(playlist.get("relation_info"))
            .and_then(|relation| as_obj(relation.get("owner")))
            .and_then(|owner| owner.get("id"))
            .map(value_text)
            .filter(|text| !text.is_empty()),
        if is_private == Some(false) && playlist_type != Some(1) {
            None
        } else {
            default_owner
                .map(|owner| owner.to_string())
                .filter(|text| !text.is_empty())
        },
    ];
    let owner_id = owner_candidates.into_iter().flatten().find(|value| {
        let length = value.chars().count();
        (1..=512).contains(&length)
            && value != "0"
            && !value
                .chars()
                .any(|ch| ch.is_whitespace() || ch.is_control())
    });
    Some(CarPlaylist {
        item,
        owner_id,
        is_private,
        playlist_type,
    })
}

/// PC passport 创建歌单列表。
pub fn playlists(root: &Value) -> Result<QishuiPlaylistsPage, String> {
    let root_obj = root
        .as_object()
        .ok_or_else(|| "汽水账号歌单列表格式异常，请稍后重试".to_string())?;
    let data = as_obj(root.get("data")).unwrap_or(root_obj);
    let rows = as_arr(data.get("playlists"))
        .ok_or_else(|| "汽水账号歌单列表格式异常，请稍后重试".to_string())?;
    let items: Vec<QishuiPlaylistItem> = rows
        .iter()
        .filter_map(|entry| {
            let entry = as_obj(Some(entry))?;
            let playlist = as_obj(entry.get("playlist")).unwrap_or(entry);
            map_playlist(playlist)
        })
        .collect();
    if !rows.is_empty() && items.is_empty() {
        return Err("汽水账号歌单列表格式异常，请稍后重试".to_string());
    }
    let mut seen = std::collections::HashSet::new();
    Ok(QishuiPlaylistsPage {
        items: items
            .into_iter()
            .filter(|item| seen.insert(item.id.clone()))
            .collect(),
    })
}

/// PC passport 收藏列表。
pub fn collected_playlists(root: &Value) -> Result<QishuiPlaylistsPage, String> {
    let root_obj = root
        .as_object()
        .ok_or_else(|| "汽水账号收藏列表格式异常，请稍后重试".to_string())?;
    let data = as_obj(root.get("data")).unwrap_or(root_obj);
    let rows = as_arr(data.get("mixed_collections"))
        .ok_or_else(|| "汽水账号收藏列表格式异常，请稍后重试".to_string())?;
    let items: Vec<QishuiPlaylistItem> = rows
        .iter()
        .filter_map(|entry| {
            let entry = as_obj(Some(entry))?;
            let playlist = as_obj(entry.get("playlist"))
                .or_else(|| as_obj(entry.get("entity")).and_then(|e| as_obj(e.get("playlist"))))?;
            map_playlist(playlist)
        })
        .collect();
    let mut seen = std::collections::HashSet::new();
    Ok(QishuiPlaylistsPage {
        items: items
            .into_iter()
            .filter(|item| seen.insert(item.id.clone()))
            .collect(),
    })
}

/// 车机目录把 vid 放在 player_info 中（顶层也可能有）；只读取标识字段。
fn track_vid(track: &Map<String, Value>) -> String {
    let direct = track.get("vid").map(value_text).unwrap_or_default();
    if !direct.is_empty() {
        return direct;
    }
    let preview = as_obj(track.get("preview"))
        .and_then(|p| p.get("vid"))
        .map(value_text)
        .unwrap_or_default();
    if !preview.is_empty() {
        return preview;
    }
    let Some(player_info) = as_obj(track.get("player_info")) else {
        return String::new();
    };
    let mut vid = player_info.get("vid").map(value_text).unwrap_or_default();
    if vid.is_empty() {
        vid = as_obj(player_info.get("full"))
            .and_then(|full| full.get("vid"))
            .map(value_text)
            .unwrap_or_default();
    }
    if vid.is_empty() {
        vid = as_obj(player_info.get("preview"))
            .and_then(|preview| preview.get("vid"))
            .map(value_text)
            .unwrap_or_default();
    }
    vid
}

/// 音质档位只保留 br / size / quality 三个目录字段。
fn track_bit_rates(track: &Map<String, Value>) -> Option<Vec<Value>> {
    fn sanitize(entries: Option<&Value>) -> Option<Vec<Value>> {
        let rows = entries?.as_array()?;
        let cleaned: Vec<Value> = rows
            .iter()
            .filter_map(|entry| {
                let item = entry.as_object()?;
                let mut out = Map::new();
                if let Some(br) = item.get("br") {
                    out.insert("br".to_string(), br.clone());
                }
                if let Some(size) = item.get("size") {
                    out.insert("size".to_string(), size.clone());
                }
                let quality = item.get("quality").map(value_text).unwrap_or_default();
                if !quality.is_empty() {
                    out.insert("quality".to_string(), Value::String(quality));
                }
                (!out.is_empty()).then_some(Value::Object(out))
            })
            .collect();
        (!cleaned.is_empty()).then_some(cleaned)
    }
    if let Some(rates) = sanitize(track.get("bit_rates")) {
        return Some(rates);
    }
    let player_info = as_obj(track.get("player_info"))?;
    sanitize(as_obj(player_info.get("full")).and_then(|full| full.get("bit_rates"))).or_else(|| {
        sanitize(as_obj(player_info.get("preview")).and_then(|preview| preview.get("bit_rates")))
    })
}

fn round_duration(value: Option<&Value>) -> Option<(f64, String)> {
    let raw = value.map(value_text)?;
    let ms = raw.parse::<f64>().ok()?;
    if !ms.is_finite() || ms < 0.0 {
        return None;
    }
    let duration = ms / 1000.0;
    let seconds = duration.round() as i64;
    let interval = format!("{:02}:{:02}", seconds / 60, seconds % 60);
    Some((duration, interval))
}

fn artist_list(items: Option<&Vec<Value>>, luna: bool) -> Vec<Value> {
    let mut artists = Vec::new();
    for artist in items.into_iter().flatten() {
        let Some(item) = artist.as_object() else {
            continue;
        };
        let mut name = if luna {
            let primary = text_of(
                Some(&Value::Object(item.clone())),
                &["name", "simple_display_name"],
            );
            if primary.is_empty() {
                as_obj(item.get("user_info"))
                    .map(|user| text_of(Some(&Value::Object(user.clone())), &["nickname"]))
                    .unwrap_or_default()
            } else {
                primary
            }
        } else {
            text_of(Some(&Value::Object(item.clone())), &["name"])
        };
        name = clean_text(&name);
        if name.is_empty() {
            continue;
        }
        let mut out = Map::new();
        let id = item.get("id").map(value_text).unwrap_or_default();
        if !id.is_empty() {
            out.insert("id".to_string(), Value::String(id));
        }
        out.insert("name".to_string(), Value::String(name));
        artists.push(Value::Object(out));
    }
    artists
}

fn artist_names(artists: &[Value]) -> String {
    let names: Vec<String> = artists
        .iter()
        .filter_map(|artist| artist.get("name").map(value_text))
        .collect();
    if names.is_empty() {
        "未知歌手".to_string()
    } else {
        names.join(" / ")
    }
}

fn build_song(
    song_id: &str,
    title: &str,
    artists: Vec<Value>,
    album: Value,
    pic_url: Option<String>,
    duration: Option<(f64, String)>,
    extra: Map<String, Value>,
) -> QishuiSong {
    let singer = artist_names(&artists);
    let album_name = album.get("name").map(value_text).unwrap_or_default();
    let mut raw = Map::new();
    raw.insert("id".to_string(), Value::String(song_id.to_string()));
    raw.insert("name".to_string(), Value::String(title.to_string()));
    raw.insert("artists".to_string(), Value::Array(artists));
    raw.insert("singer".to_string(), Value::String(singer.clone()));
    raw.insert("albumName".to_string(), Value::String(album_name.clone()));
    raw.insert("album".to_string(), album);
    if let Some((seconds, interval)) = &duration {
        raw.insert("duration".to_string(), json!(seconds));
        raw.insert("interval".to_string(), Value::String(interval.clone()));
    }
    for (key, value) in extra {
        raw.insert(key, value);
    }
    QishuiSong {
        id: song_id.to_string(),
        platform: "qs",
        title: title.to_string(),
        artist: singer,
        album: album_name,
        artwork: pic_url,
        duration: duration.as_ref().map(|(seconds, _)| *seconds),
        song_mid: song_id.to_string(),
        raw: Value::Object(raw),
    }
}

fn build_album(name: &str, id: Option<String>, pic_url: Option<&String>) -> Value {
    let mut album = Map::new();
    album.insert("name".to_string(), Value::String(name.to_string()));
    if let Some(id) = id.filter(|value| !value.is_empty()) {
        album.insert("id".to_string(), Value::String(id));
    }
    if let Some(url) = pic_url {
        album.insert("url_cover".to_string(), Value::String(url.clone()));
    }
    Value::Object(album)
}

/// 公共搜索与车机目录的 track 形状（base_info + related_info + display_info）。
pub fn search_track(track: &Map<String, Value>) -> Result<QishuiSong, String> {
    let base = as_obj(track.get("base_info"))
        .ok_or_else(|| "汽水搜索结果缺少歌曲信息，请稍后重试".to_string())?;
    let base_value = Value::Object(base.clone());
    let song_id = text_of(Some(&base_value), &["id"]);
    if song_id.is_empty() {
        return Err("汽水搜索结果缺少歌曲 ID，请稍后重试".to_string());
    }
    let title = clean_text(&text_of(Some(&base_value), &["name"]));
    if title.is_empty() {
        return Err("汽水搜索结果缺少歌曲名称，请稍后重试".to_string());
    }
    let related = as_obj(track.get("related_info"));
    let artists = artist_list(related.and_then(|r| as_arr(r.get("artist_links"))), false);
    let album_link = related.and_then(|r| as_obj(r.get("album_link")));
    let album_name = clean_text(
        &album_link
            .map(|album| text_of(Some(&Value::Object(album.clone())), &["name"]))
            .unwrap_or_default(),
    );
    let album_id = album_link
        .and_then(|album| album.get("id"))
        .map(value_text)
        .filter(|value| !value.is_empty());
    let pic_url =
        cover_url(as_obj(track.get("display_info")).and_then(|display| display.get("cover_url")));
    let duration = round_duration(base.get("duration_ms"));
    let album = build_album(&album_name, album_id, pic_url.as_ref());
    let mut extra = Map::new();
    let vid = track_vid(track);
    if !vid.is_empty() {
        extra.insert("vid".to_string(), Value::String(vid));
    }
    if let Some(rates) = track_bit_rates(track) {
        extra.insert("bit_rates".to_string(), Value::Array(rates));
    }
    Ok(build_song(
        &song_id, &title, artists, album, pic_url, duration, extra,
    ))
}

/// 账号歌单详情返回的精简 track（luna 形状）。
pub fn luna_track(track: &Map<String, Value>) -> Option<QishuiSong> {
    let track_value = Value::Object(track.clone());
    let song_id = text_of(Some(&track_value), &["id"]);
    if song_id.is_empty() {
        return None;
    }
    let raw_title = text_of(Some(&track_value), &["name"]);
    let title_source = if raw_title.is_empty() {
        text_of(Some(&track_value), &["trackName"])
    } else {
        raw_title
    };
    let title = clean_text(&title_source);
    if title.is_empty() {
        return None;
    }
    let artists = artist_list(track.get("artists").and_then(Value::as_array), true);
    let album = as_obj(track.get("album"));
    let album_name = clean_text(
        &album
            .map(|album| text_of(Some(&Value::Object(album.clone())), &["name"]))
            .unwrap_or_default(),
    );
    let album_id = album
        .and_then(|album| album.get("id"))
        .map(value_text)
        .filter(|value| !value.is_empty());
    let pic_url = cover_url(album.and_then(|album| album.get("url_cover")));
    let duration = round_duration(
        track
            .get("duration")
            .filter(|value| !value.is_null())
            .or_else(|| track.get("duration_ms")),
    );
    let album_value = build_album(&album_name, album_id, pic_url.as_ref());
    let mut extra = Map::new();
    let vid = track_vid(track);
    if !vid.is_empty() {
        extra.insert("vid".to_string(), Value::String(vid));
    }
    let media_type = track.get("media_type").map(value_text).unwrap_or_default();
    if !media_type.is_empty() {
        extra.insert("media_type".to_string(), Value::String(media_type));
    }
    if let Some(rates) = track_bit_rates(track) {
        extra.insert("bit_rates".to_string(), Value::Array(rates));
    }
    Some(build_song(
        &song_id,
        &title,
        artists,
        album_value,
        pic_url,
        duration,
        extra,
    ))
}

fn pick_track<'a>(item: &'a Map<String, Value>) -> Option<&'a Map<String, Value>> {
    if let Some(track) = as_obj(item.get("track_entity")) {
        return Some(track);
    }
    if let Some(entity) = as_obj(item.get("entity")) {
        if let Some(track) = as_obj(entity.get("track_entity")) {
            return Some(track);
        }
        if let Some(media) = as_obj(entity.get("media")) {
            if let Some(track) = as_obj(media.get("track_entity")) {
                return Some(track);
            }
        }
        if let Some(track) =
            as_obj(entity.get("track_wrapper")).and_then(|w| as_obj(w.get("track")))
        {
            return Some(track);
        }
        if let Some(track) = as_obj(entity.get("track")) {
            return Some(track);
        }
    }
    if let Some(track) = as_obj(item.get("track_wrapper")).and_then(|w| as_obj(w.get("track"))) {
        return Some(track);
    }
    if let Some(track) = as_obj(item.get("track")) {
        return Some(track);
    }
    if item.contains_key("base_info")
        || !text_of(Some(&Value::Object(item.clone())), &["id"]).is_empty()
    {
        return Some(item);
    }
    None
}

/// 解析歌单曲目页。`car=true` 使用车机目录字段（media_entities / media_list），
/// 否则使用 PC passport 的 media_resources。
pub fn parse_playlist_page(
    data: &Map<String, Value>,
    current_cursor: Option<&str>,
    car: bool,
    expected_count: Option<i64>,
) -> Result<QishuiPlaylistTracks, String> {
    let data_value = Value::Object(data.clone());
    let rows = if car {
        as_arr(data.get("media_entities")).or_else(|| as_arr(data.get("media_list")))
    } else {
        as_arr(data.get("media_resources"))
    }
    .ok_or_else(|| "汽水未返回歌单歌曲列表，请稍后重试".to_string())?;

    let mut songs = Vec::new();
    for row in rows {
        let Some(item) = row.as_object() else {
            continue;
        };
        let Some(track) = pick_track(item) else {
            continue;
        };
        if track.contains_key("base_info") {
            if let Ok(song) = search_track(track) {
                songs.push(song);
            }
        } else if let Some(song) = luna_track(track) {
            songs.push(song);
        }
    }

    let playlist = as_obj(data.get("playlist"));
    let base = playlist
        .and_then(|p| as_obj(p.get("base_info")))
        .or(playlist);
    let next = text_of(Some(&data_value), &["next_cursor"]);
    let next = (!next.is_empty()).then_some(next);
    let more_flag = text_of(Some(&data_value), &["has_more"]);
    let has_more = if more_flag.is_empty() {
        !car && next
            .as_deref()
            .is_some_and(|value| Some(value) != current_cursor && value != "0")
    } else {
        parse_bool_text(&more_flag).ok_or_else(|| "汽水歌单分页状态异常，请稍后重试".to_string())?
    };
    if has_more {
        match next.as_deref() {
            None => return Err("汽水歌单的下一页没有前进，请稍后重试".to_string()),
            Some(value) if Some(value) == current_cursor || (car && value == "0") => {
                return Err("汽水歌单的下一页没有前进，请稍后重试".to_string())
            }
            _ => {}
        }
    }
    if songs.is_empty() && (!rows.is_empty() || has_more) {
        return Err("汽水返回的歌单歌曲无法识别，请稍后重试".to_string());
    }
    let detail_count = playlist
        .and_then(|p| as_obj(p.get("resource_cnt")))
        .and_then(|cnt| cnt.get("track_cnt"))
        .map(value_text)
        .and_then(|text| text.parse::<i64>().ok())
        .or_else(|| {
            base.and_then(|b| b.get("count_tracks"))
                .map(value_text)
                .and_then(|text| text.parse::<i64>().ok())
        });
    let first_page = matches!(current_cursor, None | Some("") | Some("0"));
    if songs.is_empty() && first_page && detail_count.or(expected_count).unwrap_or(0) > 0 {
        return Err("歌单有歌曲，但汽水未返回可读取的曲目，请刷新后重试".to_string());
    }
    let title = clean_text(
        &base
            .map(|b| {
                let title = text_of(Some(&Value::Object(b.clone())), &["title"]);
                if title.is_empty() {
                    text_of(Some(&Value::Object(b.clone())), &["name"])
                } else {
                    title
                }
            })
            .unwrap_or_default(),
    );
    Ok(QishuiPlaylistTracks {
        title,
        songs,
        next_cursor: if has_more { next } else { None },
    })
}

/// 校验并归一化歌单 ID：1~30 位数字且不全为 0。
pub fn valid_playlist_id(value: &str) -> Option<String> {
    let ok = !value.is_empty()
        && value.len() <= 30
        && value.bytes().all(|b| b.is_ascii_digit())
        && value.bytes().any(|b| b != b'0');
    ok.then(|| value.to_string())
}

/// 车机创建/收藏歌单列表：返回可展示条目与同一账号会话内保留的详情参数。
pub fn car_playlist_page(
    rows: &[Value],
    default_owner: Option<&str>,
) -> (Vec<QishuiPlaylistItem>, Vec<CarPlaylist>) {
    let mut items = Vec::new();
    let mut metadata = Vec::new();
    for entry in rows {
        let Some(item) = entry.as_object() else {
            continue;
        };
        let Some(meta) = car_playlist_metadata(item, default_owner) else {
            continue;
        };
        if items
            .iter()
            .any(|existing: &QishuiPlaylistItem| existing.id == meta.item.id)
        {
            continue;
        }
        items.push(meta.item.clone());
        metadata.push(meta);
    }
    (items, metadata)
}

/// PC passport 歌单详情响应（`data` 内为 media_resources）。
pub fn passport_playlist_tracks(
    root: &Value,
    cursor: Option<&str>,
) -> Result<QishuiPlaylistTracks, String> {
    let data = root
        .get("data")
        .and_then(Value::as_object)
        .or_else(|| root.as_object())
        .ok_or_else(|| "汽水未返回歌单歌曲列表，请稍后重试".to_string())?;
    parse_playlist_page(data, cursor, false, None)
}

/// 车机歌单详情响应（`data` 内为 media_entities / media_list）。
pub fn car_playlist_tracks(
    root: &Value,
    current_cursor: Option<&str>,
    expected_count: Option<i64>,
) -> Result<QishuiPlaylistTracks, String> {
    let data = root
        .get("data")
        .and_then(Value::as_object)
        .or_else(|| root.as_object())
        .ok_or_else(|| "汽水未返回歌单歌曲列表，请稍后重试".to_string())?;
    parse_playlist_page(data, current_cursor, true, expected_count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json_value(body: &str) -> Value {
        serde_json::from_str(body).expect("json")
    }

    #[test]
    fn parses_car_profile_and_playlists() {
        let profile = profile_from_car(&json_value(
            r#"{"my_info":{"id":"42","nickname":"风宝","is_vip":true,"avatar_url":"https://cdn.example/a.jpg"}}"#,
        ))
        .expect("profile");
        assert_eq!(profile.uid, "42");
        assert_eq!(profile.nickname, "风宝");
        assert!(profile.is_vip);

        let playlist = car_playlist(
            json_value(
                r#"{"base_info":{"id":"p1","title":"我的歌单"},
                "relation_info":{"owner":{"nickname":"风宝"}},
                "display_info":{"url_cover":{"urls":["https://p3-luna.douyinpic.com/img/"],"uri":"cover"}},
                "resource_cnt":{"track_cnt":12}}"#,
            )
            .as_object()
            .unwrap(),
        )
        .expect("playlist");
        assert_eq!(playlist.id, "p1");
        assert_eq!(playlist.name, "我的歌单");
        assert_eq!(playlist.song_count, Some(12));
        assert_eq!(playlist.creator, "风宝");
        assert_eq!(
            playlist.artwork.as_deref(),
            Some("https://p3-luna.douyinpic.com/img/cover")
        );
    }

    #[test]
    fn parses_profile_from_direct_and_nested_responses() {
        let direct = profile(&json_value(
            r#"{"status_code":0,"my_info":{"id":7146240707408168993,"nickname":"风宝",
            "douyin_id":"anhe","is_vip":true,"avatar_larger":{"url_list":["https://cdn.example/a.jpg"]}}}"#,
        ))
        .expect("direct");
        assert_eq!(direct.uid, "7146240707408168993");
        assert_eq!(direct.nickname, "风宝");
        assert_eq!(direct.douyin_id, "anhe");
        assert_eq!(
            direct.avatar_url.as_deref(),
            Some("https://cdn.example/a.jpg")
        );
        assert!(direct.is_vip);
        let nested = profile(&json_value(
            r#"{"status_code":0,"data":{"my_info":{"uid":"42","name":"账号"}}}"#,
        ))
        .expect("nested");
        assert_eq!(nested.uid, "42");
        assert_eq!(nested.nickname, "账号");
        assert!(profile(&json_value(
            r#"{"status_code":0,"my_info":{"nickname":"没有 ID"}}"#
        ))
        .is_err());
    }

    #[test]
    fn parses_created_and_collected_playlists() {
        let created = playlists(&json_value(
            r#"{"status_code":0,"total_num":1,"playlists":[
            {"id":7146240707408168993,"title":"我创建的",
             "url_cover":{"uri":"p/cover","urls":["https://p3-luna.douyinpic.com/img/"],"template_prefix":"tpl"},
             "count_tracks":12,"owner":{"nickname":"风宝"}},
            {"id":"0","title":"无效"}]}"#,
        ))
        .expect("created");
        let item = created.items.first().expect("item");
        assert_eq!(item.id, "7146240707408168993");
        assert_eq!(item.name, "我创建的");
        assert_eq!(item.song_count, Some(12));
        assert_eq!(item.creator, "风宝");
        assert_eq!(
            item.artwork.as_deref(),
            Some("https://p3-luna.douyinpic.com/img/p/cover~tpl-resize:960:960.png")
        );
        assert!(playlists(&json_value(r#"{"status_code":0,"playlists":[{"id":"0"}]}"#)).is_err());

        let collected = collected_playlists(&json_value(
            r#"{"status_code":0,"total_num":2,"mixed_collections":[
            {"item_type":"playlist","playlist":{"id":"p2","title":"收藏歌单"}},
            {"item_type":"track","track":{"id":"t1","name":"歌曲"}},
            {"item_type":"playlist","playlist":{"id":"p2","title":"重复"}}]}"#,
        ))
        .expect("collected");
        assert_eq!(collected.items.len(), 1);
        assert_eq!(collected.items[0].id, "p2");
        assert_eq!(collected.items[0].name, "收藏歌单");
    }

    #[test]
    fn maps_luna_playlist_tracks_without_playback_credentials() {
        let root = json_value(
            r#"{"status_code":0,"has_more":true,"next_cursor":"3",
            "playlist":{"id":"p1","title":"我的歌单"},
            "media_resources":[{"entity":{"track_wrapper":{"track":{
                "id":7146240707408168993,"name":"歌曲","duration":202052,"vid":"v123",
                "artists":[{"id":"a1","name":"歌手"}],
                "album":{"id":"al1","name":"专辑","url_cover":"https://cdn.example/cover.jpg"},
                "bit_rates":[{"br":320000,"size":8000000,"quality":"higher","url":"https://secret.example/audio"}],
                "preview":{"vid":"preview-vid","bit_rates":[]},
                "player_info":{"token":"private-player-token"}
            }}}}]}"#,
        );
        let data = root
            .get("data")
            .and_then(Value::as_object)
            .unwrap_or(root.as_object().unwrap());
        let result = parse_playlist_page(data, None, false, None).expect("tracks");
        assert_eq!(result.title, "我的歌单");
        assert_eq!(result.next_cursor.as_deref(), Some("3"));
        let song = result.songs.first().expect("song");
        assert_eq!(song.id, "7146240707408168993");
        assert_eq!(song.song_mid, "7146240707408168993");
        assert_eq!(song.platform, "qs");
        assert_eq!(song.artist, "歌手");
        assert_eq!(song.duration, Some(202.052));
        let raw = song.raw.as_object().unwrap();
        assert_eq!(
            raw.get("id"),
            Some(&Value::String("7146240707408168993".into()))
        );
        assert_eq!(raw.get("vid"), Some(&Value::String("v123".into())));
        let rates = raw
            .get("bit_rates")
            .and_then(Value::as_array)
            .expect("rates");
        assert_eq!(rates.len(), 1);
        assert_eq!(
            rates[0].get("quality"),
            Some(&Value::String("higher".into()))
        );
        assert!(rates[0].get("url").is_none());
        let text = song.raw.to_string();
        assert!(!text.contains("private-player-token"));
        assert!(!text.contains("preview-vid"));
        assert!(!text.contains("secret.example"));
    }

    #[test]
    fn maps_search_shaped_tracks_inside_playlists() {
        let data = json_value(
            r#"{"status_code":0,"has_more":false,"media_resources":[
            {"entity":{"track_wrapper":{"track":{"base_info":{"id":"1","name":"搜索歌曲"},
            "related_info":{"artist_links":[{"name":"歌手"}]}}}}}],
            "playlist":{"title":"歌单"}}"#,
        );
        let result =
            parse_playlist_page(data.as_object().unwrap(), None, false, None).expect("tracks");
        assert_eq!(result.next_cursor, None);
        assert_eq!(result.songs.len(), 1);
        assert_eq!(result.songs[0].id, "1");
    }

    #[test]
    fn extracts_directory_vid_and_bit_rates_from_player_info_without_playback_credentials() {
        let data = json_value(
            r#"{"status_code":0,"has_more":false,"media_resources":[
            {"entity":{"track_wrapper":{"track":{
                "id":"6928594721585498114","name":"Confident","duration":248147,
                "artists":[{"id":"a1","name":"Justin Bieber"}],
                "player_info":{
                    "vid":"v07ad6ac0000c0n6nprl9hqhpqqv0bm0",
                    "full":{
                        "vid":"v07ad6ac0000c0n6nprl9hqhpqqv0bm0",
                        "bit_rates":[{"br":881092,"quality":"lossless","size":19044927},{"br":132231,"quality":"higher","size":2858176,"extra":"drop"}],
                        "video_model_info":{"url_player_info":"https://secret.example/playlist","video_model":"{\"video_list\":[{\"main_url\":\"https://secret.example/audio\"}]}"}
                    },
                    "preview":{"vid":"preview-vid","bit_rates":[{"br":68235,"quality":"medium","size":1474910}]}
                }
            }}}}]}"#,
        );
        let result =
            parse_playlist_page(data.as_object().unwrap(), None, false, None).expect("tracks");
        let raw = result.songs[0].raw.as_object().unwrap();
        assert_eq!(
            raw.get("vid"),
            Some(&Value::String("v07ad6ac0000c0n6nprl9hqhpqqv0bm0".into()))
        );
        let rates = raw
            .get("bit_rates")
            .and_then(Value::as_array)
            .expect("rates");
        assert_eq!(rates.len(), 2);
        assert_eq!(
            rates[0].get("quality"),
            Some(&Value::String("lossless".into()))
        );
        assert_eq!(rates[0].get("size"), Some(&json!(19044927u64)));
        assert!(rates[1].get("extra").is_none());
        let serialized = result.songs[0].raw.to_string();
        assert!(!serialized.contains("player_info"));
        assert!(!serialized.contains("secret.example"));
        assert!(!serialized.contains("preview-vid"));
    }

    #[test]
    fn search_shaped_tracks_keep_directory_vid_and_bit_rates_from_player_info() {
        let track = json_value(
            r#"{"base_info":{"id":"7146240707408168993","name":"晴天","duration_ms":202052},
            "related_info":{"artist_links":[{"name":"周杰伦"}]},
            "player_info":{"vid":"v02ad6g10000dc29it7og65ipmqhq560",
                "full":{"bit_rates":[{"br":132231,"quality":"higher","size":2858176}]}}
            }"#,
        );
        let song = search_track(track.as_object().unwrap()).expect("song");
        let raw = song.raw.as_object().unwrap();
        assert_eq!(
            raw.get("vid"),
            Some(&Value::String("v02ad6g10000dc29it7og65ipmqhq560".into()))
        );
        assert_eq!(
            raw.get("bit_rates").and_then(Value::as_array).map(Vec::len),
            Some(1)
        );
        assert!(!song.raw.to_string().contains("player_info"));
    }

    #[test]
    fn reads_car_playlist_pages_through_the_public_directory_and_preserves_cursor() {
        let metadata = car_playlist_metadata(
            json_value(
                r#"{"base_info":{"id":9007199254740993011,"owner_id":9007199254740993022,"title":"测试歌单","type":2,"is_private":false},
                "relation_info":{"owner":{"id":"secondary"}},"resource_cnt":{"track_cnt":3}}"#,
            )
            .as_object()
            .unwrap(),
            None,
        )
        .expect("metadata");
        assert_eq!(metadata.owner_id.as_deref(), Some("9007199254740993022"));
        let data = json_value(
            r#"{"has_more":true,"next_cursor":"page/+002=","media_entities":[
            {"track_entity":{"base_info":{"id":9007199254740993033,"name":"歌曲","duration_ms":202052},
                "related_info":{"artist_links":[{"name":"歌手"}]},"player_info":{"token":"fixture-only"}}},
            {"entity":{"media":{"track_entity":{"base_info":{"id":"2","name":"次曲"}}}}}],
            "playlist":{"base_info":{"title":"测试歌单"}}}"#,
        );
        let first =
            parse_playlist_page(data.as_object().unwrap(), Some("0"), true, Some(3)).expect("page");
        assert_eq!(first.title, "测试歌单");
        assert_eq!(first.songs.len(), 2);
        assert_eq!(first.songs[0].id, "9007199254740993033");
        assert_eq!(first.songs[1].id, "2");
        assert_eq!(first.songs[0].artist, "歌手");
        assert!(!first.songs[0].raw.to_string().contains("fixture-only"));
        assert_eq!(first.next_cursor.as_deref(), Some("page/+002="));

        let last = parse_playlist_page(
            json_value(r#"{"has_more":false,"media_entities":[{"entity":{"track":{"id":"3","name":"末曲"}}}]}"#)
                .as_object()
                .unwrap(),
            first.next_cursor.as_deref(),
            true,
            None,
        )
        .expect("last");
        assert_eq!(last.songs.len(), 1);
        assert_eq!(last.songs[0].id, "3");
        assert_eq!(last.next_cursor, None);
    }

    #[test]
    fn non_empty_or_stuck_car_responses_do_not_masquerade_as_empty_playlist() {
        for body in [
            r#"{"media_entities":[{"unexpected":{}}],"has_more":false}"#,
            r#"{"media_entities":[],"has_more":true,"next_cursor":"later"}"#,
            r#"{"media_entities":[{"track":{"id":"5","name":"歌曲"}}],"has_more":true,"next_cursor":"0"}"#,
            r#"{"playlist":{"resource_cnt":{"track_cnt":3}},"media_entities":[],"has_more":false}"#,
            r#"{"playlist":{},"has_more":false}"#,
        ] {
            let value = json_value(body);
            assert!(
                parse_playlist_page(value.as_object().unwrap(), Some("0"), true, None).is_err(),
                "{body}"
            );
        }
        let value = json_value(
            r#"{"playlist":{"resource_cnt":{"track_cnt":0}},"media_entities":[],"has_more":false}"#,
        );
        let empty = parse_playlist_page(value.as_object().unwrap(), Some("0"), true, Some(3))
            .expect("empty");
        assert!(empty.songs.is_empty());
        assert_eq!(empty.next_cursor, None);
    }

    #[test]
    fn validates_playlist_id() {
        assert_eq!(
            valid_playlist_id("9007199254740993011").as_deref(),
            Some("9007199254740993011")
        );
        assert_eq!(valid_playlist_id("0"), None);
        assert_eq!(valid_playlist_id(""), None);
        assert_eq!(valid_playlist_id("abc"), None);
        assert_eq!(valid_playlist_id("12 34"), None);
    }
}
