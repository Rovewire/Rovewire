use image::{ExtendedColorType, ImageEncoder, codecs::png::PngEncoder};
use rovewire_core::{
    canonical::sha256_hex,
    exchange::{Binding, Journal},
};
use serde_json::json;

pub fn png(size: usize) -> Vec<u8> {
    // Pad an ancillary eXIf chunk so the PNG ends at the exact byte boundary.
    let encode = |exif| {
        let mut bytes = Vec::new();
        let mut encoder = PngEncoder::new(&mut bytes);
        encoder.set_exif_metadata(exif).unwrap();
        encoder
            .write_image(&[0, 0, 0], 1, 1, ExtendedColorType::Rgb8)
            .unwrap();
        bytes
    };
    let mut exif = b"II*\0\x08\0\0\0\0\0\0\0\0\0".to_vec();
    exif.resize(size - encode(vec![]).len() - 12, 0);
    let bytes = encode(exif);
    assert_eq!(bytes.len(), size);
    bytes
}

/// Stage a verified resource without sending thousands of network round trips.
pub fn stage(journal: &mut Journal, peer: &str, binding: &Binding, data: &[u8]) -> String {
    let begin = json!({
        "kind":"image", "name":"screenshot.png", "media_type":"image/png",
        "bytes":data.len().to_string(), "sha256":sha256_hex(data)
    });
    let (reply, _) = journal
        .resource(peer, binding, "resource.begin", &begin, &[])
        .unwrap();
    let id = &reply["upload_id"];
    for (i, chunk) in data.chunks(32768).enumerate() {
        let write =
            json!({"upload_id":id,"offset":(i*32768).to_string(),"chunk_sha256":sha256_hex(chunk)});
        journal
            .resource(peer, binding, "resource.write", &write, chunk)
            .unwrap();
    }
    let finish = json!({"upload_id":id});
    let (reply, _) = journal
        .resource(peer, binding, "resource.finish", &finish, &[])
        .unwrap();
    reply["resource_id"].as_str().unwrap().into()
}
