"""AI 이미지 생성 연결부.

참가자가 화면에서 "이런 이미지 만들어 줘"라고 요청하면 서버가 generate_image(prompt) 를 부릅니다.
사용할 AI 서비스의 API를 호출해 이미지 바이트(png/jpg/webp)를 돌려주도록 이 함수만 채우면 됩니다.
돌려준 이미지는 images/ai/ 에 저장되고, 화면에서 바로 과녁으로 뜹니다.

AI 쪽에서 직접 이미지를 보내고 싶다면 서버에 이렇게 보내도 됩니다:
    POST http://localhost:8000/api/ai/image
    {"name": "이미지 이름", "image": "<base64 또는 data:image/png;base64,...>", "difficulty": 3}

과녁에 잘 맞도록 프롬프트에 붙이는 기본 문구 (원하면 수정):
"""

TARGET_STYLE = "single character, front view, face clearly visible, centered, plain background, square image"


def generate_image(prompt: str) -> bytes:
    full_prompt = f"{prompt}, {TARGET_STYLE}"
    # 예시) 사용할 AI의 이미지 생성 API를 호출해 결과 이미지 바이트를 return
    #   return call_my_ai(full_prompt)
    raise NotImplementedError(full_prompt)
