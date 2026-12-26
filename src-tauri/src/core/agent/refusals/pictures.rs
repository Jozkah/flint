//! Pictures for a model that sees none, or only so many. They stay in the
//! conversation, so one of them had every later step refused as well.

use serde_json::{json, Value};

use super::{pattern, says, Pattern};

static NOT_TAKEN: Pattern = Pattern::new(|| {
    pattern(
        r#"supports? image input|(images?|vision|multimodal)\b[^.\n]{0,40}\bnot (supported|enabled|allowed)|(does not|doesn't) support (the )?(image|vision)|not a multimodal model|required for image input|image_url is only supported|unknown variant [`'"]?image_url|content.{0,80}(must|should) be a (valid )?string|at most \d+ image"#,
    )
});
static AT_MOST: Pattern = Pattern::new(|| pattern(r"at most (\d+) image"));

const STAND_IN: &str = "(image omitted: the model does not accept image input)";

/// How many pictures one model at one address takes, when that is known.
#[derive(Default)]
pub(super) struct Pictures {
    most: Option<usize>,
}

fn is_picture(part: &Value) -> bool {
    part["type"] == "image_url"
}

impl Pictures {
    /// Leaves the newest it takes.
    pub(super) fn fit(&self, body: &mut Value) {
        let Some(most) = self.most else {
            return;
        };
        let messages = body.get_mut("messages").and_then(Value::as_array_mut);
        let parts = messages
            .into_iter()
            .flatten()
            .filter_map(|message| message.get_mut("content")?.as_array_mut())
            .flatten();
        let pictures: Vec<&mut Value> = parts.filter(|part| is_picture(part)).collect();
        let surplus = pictures.len().saturating_sub(most);
        for picture in pictures.into_iter().take(surplus) {
            *picture = json!({ "type": "text", "text": STAND_IN });
        }
    }

    pub(super) fn learn(&mut self, said: &str, sent: &Value) -> bool {
        let mut messages = sent["messages"].as_array().into_iter().flatten();
        let has_some = messages
            .any(|message| message["content"].as_array().is_some_and(|parts| parts.iter().any(is_picture)));
        if !has_some || !says(said, &NOT_TAKEN) {
            return false;
        }
        let most = AT_MOST.as_ref().and_then(|re| re.captures(said)?.get(1)?.as_str().parse().ok());
        self.most = Some(most.unwrap_or(0));
        true
    }
}
